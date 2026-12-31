<script>
	import { onMount } from 'svelte';
	import { fly } from 'svelte/transition';
	import { ClockArrowUp, Settings } from '@lucide/svelte';
	import { page } from '$app/state';
	import Tables from '#lib/components/Tables/Tables.svelte';
	import WeeklyResultsWorkflow from '#lib/components/Redtooth/WeeklyResultsWorkflow.svelte';
	import {
		pointsForPlace,
		searchRedtoothPlayers,
		applyLocalResult,
		projectedRows
	} from '#lib/redtooth.js';


	/** @typedef {{ sb:number; bb:number; minutes:number; game?:string; break?:boolean }} BlindLevel */
	/** @typedef {{
	 * id:number;
	 * name:string;
	 * table:number;
	 * seat:number;
	 * buyIns:number;
	 * rebuys:number;
	 * topUps:number;
	 * paid:boolean;
	 * eliminated:boolean;
	 * eliminatedAt:number|null;
	 * redtoothId:number|null;
	 * redtoothGames:number;
	 * redtoothPoints:number;
	 * redtoothConfirmed:boolean;
	 * redtoothPendingPoints:number;
	 * guest:boolean;
	 * }} Player */

	const venueId = $derived(Number(page.params.venueid));
	let venueName = $state('Selected venue');
	let redtoothWeek = $state(null);
	let weeklyWorkflowDismissed = $state(false);
	let tournamentLoaded = $state(false);
	let tournamentLoadError = $state('');
	/** @type {ReturnType<typeof setInterval> | null} */
	let syncInterval = null;
	/** @type {EventSource | null} */
	let tournamentEvents = null;
	let eventRefreshPending = false;
	let savingTournament = false;
	let savePending = false;
	/** @type {ReturnType<typeof setTimeout> | null} */
	let playerSaveTimer = null;

	// Player changes are persisted shortly after the action rather than waiting
	// for the five-second background sync. The existing save queue serializes writes.
	function schedulePlayerSave() {
		if (playerSaveTimer !== null) clearTimeout(playerSaveTimer);
		playerSaveTimer = setTimeout(() => {
			playerSaveTimer = null;
			void saveTournament();
		}, 250);
	}
	let lastSavedSnapshot = '';
	let lastSavedRedtoothSnapshot = '';
	let lastSavedSettingsSnapshot = '';
	let lastSavedLevelsSnapshot = '';
	let castStatus = $state('');
	let timerCompact = $state(false);
	const games = ['NLH', 'PLO5', 'Pineapple', 'PLO4', 'Crazy Pineapple'];
	const seats = [1, 2, 3, 4, 5, 6, 7, 8];
	const finalSeats = [1, 2, 3, 4, 5, 6, 7, 8];

	/** @param {string} action @param {number} playerId @param {Record<string, any>} fields */
	async function sendPlayerCommand(action, playerId, fields = {}) {
		try {
			const response = await fetch(`/api/tournament/${venueId}`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action, playerId, ...fields })
			});
			if (!response.ok) throw new Error('Player update was rejected.');
		} catch (error) {
			console.error('Player command failed:', error);
			void refreshServerTimer();
			void loadTournament();
		}
	}

	/** @param {number} id */
	function togglePaid(id) {
		const p = players.find((x) => x.id === id);

		if (p) {
			p.paid = !p.paid;
			void sendPlayerCommand('setPlayerPaid', id, { paid: p.paid });
		}
	}

	/** @type {BlindLevel[]} */
	const defaultLevels = [
		{ sb: 25, bb: 50, minutes: 15, game: 'NLH' },
		{ sb: 50, bb: 100, minutes: 15, game: 'NLH' },
		{ sb: 100, bb: 200, minutes: 15, game: 'NLH' },
		{ sb: 200, bb: 400, minutes: 15, game: 'NLH' },
		{ sb: 0, bb: 0, minutes: 15, break: true }
	];

	let levels = $state(defaultLevels.map((x) => ({ ...x })));

	/** @type {string[]} */
	const defaultPlayers = [];

	/** @type {Player[]} */
	let players = $state(
		defaultPlayers.map((name, index) => ({
			id: index + 1,
			name,
			table: 0,
			seat: 0,
			buyIns: 1,
			rebuys: 0,
			topUps: 0,
			paid: false,
			eliminated: false,
			eliminatedAt: null,
			redtoothId: null,
			redtoothGames: 0,
			redtoothPoints: 0,
			redtoothConfirmed: false,
			redtoothPendingPoints: 0,
			guest: false
		}))
	);

	let nextPlayerId = defaultPlayers.length + 1;
	let newPlayerName = $state('');
	/**
	 * @typedef {{
	 *   position: number;
	 *   name: string;
	 *   games: number;
	 *   points: number;
	 *   redtoothId: number | null;
	 *   qualificationMarker: 'regional' | 'playoff' | null;
	 *   qualification: 'regional' | 'playoff' | null;
	 *   localGames?: number;
	 *   localPoints?: number;
	 *   pendingPoints?: number;
	 *   confirmedPoints?: number;
	 *   confirmedGames?: number;
	 *   projectedPosition?: number;
	 * }} RedtoothRow
	 */

	// Redtooth league
	/** @type {RedtoothRow[]} */
	let redtoothPlayers = $state([]);
	/** @type {RedtoothRow[]} */
	let redtoothPlayerDirectory = $state([]);

	/** @type {boolean} */
	let redtoothLoading = $state(false);

	/** @type {string} */
	let redtoothError = $state('');

	/** @type {string | null} */
	let redtoothFetchedAt = $state(null);
	/** Standings returned by the same public tournament endpoint used by the TV display. */
	let dashboardStandings = $state([]);
	let skillStandings = $state([]);

	// Add-player Redtooth autocomplete
	/** @type {RedtoothRow[]} */
	let redtoothSearchResults = $state([]);

	/** @type {RedtoothRow | null} */
	let redtoothSelectedPlayer = $state(null);

	/** @type {ReturnType<typeof setTimeout> | null} */
	let redtoothSearchTimer = null;

	/** @typedef {{
	 * venueid: number;
	 * venuename: string;
	 * address1: string;
	 * address2: string;
	 * town: string;
	 * county: string;
	 * postcode: string;
	 * gamenight: string;
	 * distanceMiles: number;
	 * active: string;
	 * lat: number;
	 * lng: number;
	 * }} RedtoothVenue */

	/** @type {RedtoothVenue[]} */
	let redtoothVenues = $state([]);

	let redtoothVenueSearch = $state('');
	let redtoothVenueLoading = $state(false);
	let redtoothVenueError = $state('');

	/** @type {ReturnType<typeof setTimeout> | null} */
	let redtoothVenueSearchTimer = null;

	/** @type {{ venueid:number; venuename:string; address1:string; address2:string; town:string; county:string; postcode:string; gamenight:string; distanceMiles:number; active:string; lat:number; lng:number } | null} */
	let redtoothSelectedVenue = $state(null);
	let currentLevel = $state(0);
	let remainingMs = $state(defaultLevels[0].minutes * 60_000);
	let levelStartedAt = $state(0);
	let levelEndsAt = $state(0);
	let serverClockOffsetMs = $state(0);
	let levelDurationMs = $state(defaultLevels[0].minutes * 60_000);
	let running = $state(false);
	let soundEnabled = $state(true);
	let announcementEnabled = $state(true);
	let notificationStatus = $state('');
	/** @type {{ prompt: () => void, userChoice: Promise<{ outcome: string }> } | null} */
	let installPrompt = $state(null);
	let installStatus = $state('');
	let appInstalled = $state(false);
	let installStateChecked = $state(false);
	let installGateComplete = $state(false);
	let dontAskInstallAgain = $state(false);
	let buyInAmount = $state(5);
	let tournamentStarted = $state(false);
	let keepScreenAwake = $state(true);
	/** @type {{ release: () => Promise<void>; addEventListener: (type: string, listener: () => void, options?: { once?: boolean }) => void } | null} */
	let screenWakeLock = null;
	let wakeLockRequestPending = false;
	let mixedGames = $state(false);
	// timer | tables | setup | blindlevels | payouts
	let activeTab = $state('dashboard');
	/** @type {{ id:string; playerName:string; createdAt:number } | null} */
	let eliminationEvent = $state(null);
	/** @type {{ id:string; text:string; createdAt:number } | null} */
	let announcementEvent = $state(null);
	/** @type {{ id:string; text:string; createdAt:number } | null} */
	let tableMoveEvent = $state(null);
	let tableNames = $state({});
	let balanceMessage = $state('');
	let balanceAction = $state('move');
	let redtoothShowTournament = $state(false);
	let redtoothTransitionPaused = $state(false);
	/** @type {ReturnType<typeof setTimeout> | null} */
	let redtoothViewTimer = null;

	/** @type {{id:number; name:string; from:number; to:number; seat:number}[]} */
	let balanceSuggestions = $state([]);
	let balanceChoiceOptions = $state([]);

	let showClock = $state(false);
	let showSettings = $state(false);
let showHistoricalLeagueEditor = $state(false);
	let maxRebuys = $state(0);
	let maxTopUps = $state(0);
	let maxTables = $state(10);
	let clockRemaining = $state(30);
	let clockRunning = $state(false);

	/** @type {ReturnType<typeof setInterval> | null} */
	let clockInterval = null;

	let tournamentMode = $state('paused');

	/** @type {number | null} */
	let frame = null;
	// Keep the animation-frame clock accurate, but only publish timer state four
	// times per second. The countdown itself is derived from the absolute start time. 
	let lastTimerRenderAt = 0;

	/** @type {ReturnType<typeof setTimeout> | null} */
	let transitionTimer = null;


	const activePlayers = $derived(players.filter((player) => !player.eliminated));
	const eliminatedPlayers = $derived(players.filter((player) => player.eliminated));
	const activePlayerCount = $derived(activePlayers.length);
	const eliminatedPlayersByPosition = $derived(
		[...eliminatedPlayers]
			.sort((a, b) => Number(b.eliminatedAt ?? 0) - Number(a.eliminatedAt ?? 0))
			.map((player, index) => ({
				...player,
				eliminationPosition: activePlayerCount + index + 1
			}))
	);
	const tournamentResults = $derived(activePlayerCount === 1
		? [{ ...activePlayers[0], eliminationPosition: 1 }, ...eliminatedPlayersByPosition]
		: eliminatedPlayersByPosition);
	const eliminatedCount = $derived(eliminatedPlayers.length);
	const currentBlinds = $derived(levels[currentLevel]);

	const previousBlinds = $derived(currentLevel > 0 ? levels[currentLevel - 1] : null);
	const nextLevelIndex = $derived(Math.min(currentLevel + 1, levels.length - 1));
	const nextBlinds = $derived(levels[nextLevelIndex]);

	const currentGame = $derived(
		currentBlinds?.break ? 'BREAK' : mixedGames ? (currentBlinds?.game ?? '') : 'POKER'
	);

	const nextGame = $derived(
		nextBlinds?.break
			? 'BREAK'
			: mixedGames
				? (nextBlinds?.game ?? '')
				: 'BLINDS'
	);

	const progress = $derived(
		levelDurationMs > 0 ? Math.max(0, Math.min(100, (remainingMs / levelDurationMs) * 100)) : 0
	);

	const displaySeconds = $derived(Math.max(0, Math.ceil(remainingMs / 1000)));

	const formattedTime = $derived(formatTime(displaySeconds));

	const isFinalTable = $derived(activePlayerCount > 0 && activePlayerCount <= 8);
	const tableCount = $derived(
		players.reduce((highest, player) => Math.max(highest, Number(player.table) || 0), 0)
	);
	const redtoothRegionalPlaces = $derived(
		redtoothPlayers.filter((row) => row.qualification === 'regional').length
	);

	const redtoothPlayoffPlaces = $derived(
		redtoothPlayers.filter((row) => row.qualification === 'playoff').length
	);

	// The directory is also populated from the same Redtooth response and can
	// remain available when the active-season array has not yet been hydrated.
	// Only use directory entries with a real current-season position so that
	// previous-season autocomplete-only players are not shown as zero-point rows.
	const dashboardLeagueSource = $derived(
		redtoothPlayers.length
			? redtoothPlayers
			: redtoothPlayerDirectory.filter((row) => Number(row.position) > 0)
	);

	const redtoothLeague = $derived(
		projectedRows(/** @type {import('#lib/redtooth.js').RedtoothRow[]} */ (dashboardLeagueSource)).map((/** @type {import('#lib/redtooth.js').RedtoothRow} */ row) => {
			const projectedPosition = row.projectedPosition ?? 0;

			return {
				...row,
				projectedPosition,
				projectedQualification:
					redtoothRegionalPlaces > 0 && projectedPosition <= redtoothRegionalPlaces
						? 'regional'
						: redtoothPlayoffPlaces > 0 && projectedPosition <= redtoothPlayoffPlaces
							? 'playoff'
							: null
			};
		})
	);

	/**
	 * @param {string} query
	 */
	async function searchRedtoothVenues(query) {
		const value = query.trim();

		if (redtoothVenueSearchTimer !== null) {
			clearTimeout(redtoothVenueSearchTimer);
			redtoothVenueSearchTimer = null;
		}

		if (!value) {
			redtoothVenues = [];
			redtoothVenueError = '';
			return;
		}

		redtoothVenueSearchTimer = setTimeout(async () => {
			redtoothVenueLoading = true;
			redtoothVenueError = '';

			try {
				const response = await fetch(
					`/api/redtooth?mode=venues&query=${encodeURIComponent(value)}`
				);

				const data = await response.json();

				if (!response.ok || !data.ok) {
					throw new Error(data.error || 'Unable to search for Redtooth venues.');
				}

				redtoothVenues = data.venues ?? [];

				if (redtoothVenues.length === 0) {
					redtoothVenueError = 'No Redtooth venues found nearby.';
				}
			} catch (error) {
				console.error('Redtooth venue search failed:', error);

				redtoothVenues = [];
				redtoothVenueError =
					error instanceof Error ? error.message : 'Unable to search for Redtooth venues.';
			} finally {
				redtoothVenueLoading = false;
			}
		}, 350);
	}

	/**
	 * @param {RedtoothVenue} venue
	 */
	function selectRedtoothVenue(venue) {
		redtoothSelectedVenue = venue;

		redtoothVenueSearch = [venue.venuename, venue.address1, venue.town, venue.postcode]
			.filter(Boolean)
			.join(', ');

		redtoothVenues = [];
		redtoothVenueError = '';

		refreshRedtooth();
	}

	const tournamentRedtoothRows = $derived.by(() => {
		const active = [...activePlayers].sort((a, b) => {
				const aRow = redtoothLeague.find((/** @type {import('#lib/redtooth.js').RedtoothRow} */ row) => row.redtoothId === a.redtoothId);
				const bRow = redtoothLeague.find((/** @type {import('#lib/redtooth.js').RedtoothRow} */ row) => row.redtoothId === b.redtoothId);

				// Keep the same order as the Redtooth league table.
				if (aRow && bRow) {
					return aRow.projectedPosition - bRow.projectedPosition;
				}

				// Linked players come before unlinked players.
				if (aRow && !bRow) return -1;
				if (!aRow && bRow) return 1;

				// Preserve tournament player order for unlinked players.
				return players.indexOf(a) - players.indexOf(b);
			});

		const eliminated = eliminatedPlayersByPosition;

		return [
			...active.map((player, index) => ({
				player,
				row: redtoothLeague.find((/** @type {import('#lib/redtooth.js').RedtoothRow} */ redtoothRow) => redtoothRow.redtoothId === player.redtoothId),
				displayPosition: index + 1
			})),
			...eliminated.map((player) => ({
				player,
				row: redtoothLeague.find((redtoothRow) => redtoothRow.redtoothId === player.redtoothId),
				displayPosition: player.eliminationPosition
			}))
		];
	});
	const totalEntries = $derived(
		players.reduce((sum, p) => sum + p.buyIns + p.rebuys + p.topUps, 0)
	);

	const prizePool = $derived(totalEntries * buyInAmount);
	/** @type {HTMLAudioElement | null} */
	let eliminationSound = null;
	let lastPlayedEliminationEventId = '';
	/** @type {number | null} */
	let swipedPlayerId = $state(null);
	let playerSwipeStartX = 0;
	let playerSwipeOffset = $state(0);

	/** @param {PointerEvent} event @param {number} playerId */
	function startPlayerSwipe(event, playerId) {
		swipedPlayerId = playerId;
		playerSwipeStartX = event.clientX;
		playerSwipeOffset = 0;
		/** @type {HTMLElement} */ (event.currentTarget).setPointerCapture(event.pointerId);
	}

	/** @param {PointerEvent} event @param {number} playerId */
	function movePlayerSwipe(event, playerId) {
		if (swipedPlayerId !== playerId) return;
		playerSwipeOffset = Math.max(-112, Math.min(112, event.clientX - playerSwipeStartX));
	}

	/** @param {number} playerId */
	function endPlayerSwipe(playerId) {
		if (swipedPlayerId !== playerId) return;
		const swipeDistance = playerSwipeOffset;
		swipedPlayerId = null;
		playerSwipeOffset = 0;

		const player = players.find((item) => item.id === playerId);
		if (!player) return;

		if (swipeDistance <= -82) {
			if (player.eliminated) restorePlayer(playerId);
			else removePlayer(playerId);
		} else if (swipeDistance >= 82) {
			togglePaid(playerId);
		}
	}

	function cancelPlayerSwipe() {
		swipedPlayerId = null;
		playerSwipeOffset = 0;
	}



	/**
	 * The payout schedule is expressed as cash amounts for a £5 entry.
	 * The schedule scales proportionally if the entry price is changed.
	 * @param {number} pot
	 */
	function calculatePayouts(pot) {
		const total = Math.max(0, Number(pot) || 0);
		const entrants = totalEntries;
		if (total <= 0 || entrants === 0) return [];

		if (entrants <= 6) {
			return [{ place: 1, amount: total }];
		}

		/** @type {Record<number, number[]>} */
		const schedule = {
			7: [30, 5],
			8: [30, 10],
			9: [30, 10, 5],
			10: [30, 15, 5],
			11: [35, 15, 5],
			12: [40, 15, 5],
			13: [40, 20, 5],
			14: [45, 20, 5],
			15: [50, 20, 5],
			16: [50, 25, 5],
			17: [55, 25, 5],
			18: [60, 25, 5],
			19: [60, 30, 5],
			20: [60, 30, 10],
			21: [65, 30, 10],
			22: [70, 30, 10],
			23: [70, 35, 10],
			24: [75, 35, 10],
			25: [80, 35, 10],
			26: [80, 40, 10],
			27: [85, 40, 10],
			28: [85, 40, 15]
		};
		const base = schedule[Math.min(entrants, 28)] ?? schedule[28];
		const scale = Math.max(0, Number(buyInAmount) || 0) / 5;
		const amounts = base.map((amount) => amount * scale);

		// For fields above 28 entries, add the extra entries to first place.
		if (entrants > 28) amounts[0] += (entrants - 28) * 5 * scale;

		return amounts.map((amount, index) => ({
			place: index + 1,
			amount: Math.round(amount * 100) / 100
		}));
	}

/** @type {{ place: number; amount: number }[]} */
	const payouts = $derived(calculatePayouts(prizePool));
	const payoutTotal = $derived(payouts.reduce((sum, payout) => sum + payout.amount, 0));

	/** @param {number} seconds */
	function formatTime(seconds) {
		const safe = Math.max(0, Math.floor(seconds));

		return `${String(Math.floor(safe / 60)).padStart(
			2,
			'0'
		)}:${String(safe % 60).padStart(2, '0')}`;
	}

	function now() {
		return typeof performance !== 'undefined' ? performance.now() : Date.now();
	}

	async function refreshServerTimer() {
		try {
			const response = await fetch(`/api/tournament/${venueId}`, { cache: 'no-store' });
			const result = await response.json();
			const state = result?.state;
			if (!response.ok || !state) return;
			if (Number.isFinite(Number(state.serverNow))) serverClockOffsetMs = Number(state.serverNow) - Date.now();
			levelEndsAt = state.running ? Number(state.levelEndsAt) || 0 : 0;
			const previousLevel = currentLevel;
			currentLevel = Math.min(Number(state.currentLevel) || 0, levels.length - 1);
			levelDurationMs = Math.max(1, Number(levels[currentLevel]?.minutes) || 1) * 60_000;
			remainingMs = Math.max(0, Number(state.remainingMs) || 0);
			running = Boolean(state.running);
			tournamentStarted = Boolean(state.tournamentStarted || state.running);
			announcementEvent = state.announcementEvent ?? announcementEvent;
			levelStartedAt = now() - (levelDurationMs - remainingMs);
			tournamentMode = running ? (currentBlinds?.break ? 'break' : 'play') : 'paused';
			if (previousLevel !== currentLevel && soundEnabled) playAlarm();
			if (frame !== null) cancelAnimationFrame(frame);
			lastTimerRenderAt = 0;
			frame = running ? requestAnimationFrame(syncTimer) : null;
		} catch (error) {
			console.warn('Unable to refresh server timer:', error);
		}
	}

	function shouldKeepScreenAwake() {
		return keepScreenAwake && tournamentLoaded && tournamentStarted && players.length > 1 && activePlayerCount > 1;
	}

	async function updateScreenWakeLock() {
		if (typeof navigator === 'undefined') return;
		if (!shouldKeepScreenAwake()) {
			if (screenWakeLock) {
				const lock = screenWakeLock;
				screenWakeLock = null;
				try { await lock.release(); } catch (error) { console.warn('Unable to release screen wake lock:', error); }
			}
			return;
		}
		if (document.visibilityState !== 'visible' || screenWakeLock || wakeLockRequestPending) return;
		const wakeLockApi = /** @type {Navigator & { wakeLock?: { request: (type: 'screen') => Promise<{ release: () => Promise<void>; addEventListener: (type: string, listener: () => void, options?: { once?: boolean }) => void }> }} */ (navigator).wakeLock;
		if (!wakeLockApi?.request) return;
		wakeLockRequestPending = true;
		try {
			const lock = await wakeLockApi.request('screen');
			screenWakeLock = lock;
			lock.addEventListener('release', () => {
				if (screenWakeLock === lock) screenWakeLock = null;
			}, { once: true });
		} catch (error) {
			// Browsers may deny the lock because of battery saver, permissions or device policy.
			console.warn('Screen wake lock was not granted:', error);
		} finally {
			wakeLockRequestPending = false;
		}
	}

	$effect(() => {
		const shouldHoldLock = keepScreenAwake && tournamentLoaded && tournamentStarted && players.length > 1 && activePlayerCount > 1;
		void shouldHoldLock;
		void updateScreenWakeLock();
	});

	function syncTimer(timestamp = now()) {
		if (!running) return;

		// Calculate against the clock baseline rather than decrementing a counter,
		// avoiding drift while reducing reactive updates from ~60Hz to 4Hz.
		const nextRemainingMs = Math.max(0, levelEndsAt > 0 ? levelEndsAt - (Date.now() + serverClockOffsetMs) : levelStartedAt + levelDurationMs - now());
		if (nextRemainingMs <= 0) {
			remainingMs = 0;
			lastTimerRenderAt = timestamp;
			frame = null;
			void refreshServerTimer();
			return;
		}

		if (timestamp - lastTimerRenderAt >= 250) {
			remainingMs = nextRemainingMs;
			lastTimerRenderAt = timestamp;
		}

		frame = requestAnimationFrame(syncTimer);
	}

	/** @param {'start'|'pause'|'nextLevel'|'previousLevel'|'selectLevel'|'reset'} action @param {number} [index] */
	async function sendTimerCommand(action, index) {
		try {
			const response = await fetch(`/api/tournament/${venueId}`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action, ...(index === undefined ? {} : { index }) })
			});
			const result = await response.json();
			if (!response.ok || !result?.state) throw new Error(result?.error || 'Timer command failed.');
			const state = result.state;
			if (Number.isFinite(Number(state.serverNow))) serverClockOffsetMs = Number(state.serverNow) - Date.now();
			levelEndsAt = state.running ? Number(state.levelEndsAt) || 0 : 0;
			currentLevel = Math.min(Number(state.currentLevel) || 0, levels.length - 1);
			levelDurationMs = Math.max(1, Number(levels[currentLevel]?.minutes) || 1) * 60_000;
			remainingMs = Math.max(0, Number(state.remainingMs) || 0);
			running = Boolean(state.running);
			tournamentStarted = Boolean(state.tournamentStarted || state.running);
			levelStartedAt = now() - (levelDurationMs - remainingMs);
			tournamentMode = running ? (currentBlinds?.break ? 'break' : 'play') : 'paused';
			if (frame !== null) cancelAnimationFrame(frame);
			lastTimerRenderAt = 0;
			frame = running ? requestAnimationFrame(syncTimer) : null;
			lastSavedSnapshot = '';
		} catch (error) {
			console.error('Timer command failed:', error);
			await refreshServerTimer();
		}
	}

	/** @param {string} value */
	function base64UrlToUint8Array(value) {
		const padding = '='.repeat((4 - (value.length % 4)) % 4);
		const base64 = (value + padding).replace(/-/g, '+').replace(/_/g, '/');
		const raw = atob(base64);
		return Uint8Array.from([...raw].map((character) => character.charCodeAt(0)));
	}

	async function enableBlindNotifications() {
		try {
			if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
				notificationStatus = 'Push notifications are not supported by this browser.';
				return;
			}
			const permission = await Notification.requestPermission();
			if (permission !== 'granted') {
				notificationStatus = 'Notifications are blocked. Allow them in your browser settings.';
				return;
			}
			const keyResponse = await fetch(`/api/notifications/${venueId}`);
			const { publicKey } = await keyResponse.json();
			if (!publicKey) {
				notificationStatus = 'Push notifications need server keys to be configured.';
				return;
			}
			const registration = await navigator.serviceWorker.register('/service-worker.js');
			let subscription = await registration.pushManager.getSubscription();
			if (!subscription) {
				subscription = await registration.pushManager.subscribe({
					userVisibleOnly: true,
					applicationServerKey: base64UrlToUint8Array(publicKey)
				});
			}
			const response = await fetch(`/api/notifications/${venueId}`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(subscription)
			});
			if (!response.ok) throw new Error('Unable to register push subscription.');
			notificationStatus = 'Blind alerts enabled on this device.';
		} catch (error) {
			console.error('Unable to enable blind notifications:', error);
			notificationStatus = 'Could not enable notifications. Check browser permission and server setup.';
		}
	}

	function start() {
		if (running || !currentBlinds) return;
		void sendTimerCommand('start');
	}

	function pause() {
		if (!running) return;
		void sendTimerCommand('pause');
	}

	function toggleTimer() {
		running ? pause() : start();
	}

	/** @param {number} index */
	function setLevel(index) {
		currentLevel = Math.max(0, Math.min(levels.length - 1, index));

		levelDurationMs = levels[currentLevel].minutes * 60_000;

		remainingMs = levelDurationMs;
	}

	function resetTimer() {
		if (transitionTimer !== null) clearTimeout(transitionTimer);
		transitionTimer = null;
		void sendTimerCommand('reset');
	}

	function finishLevel() {
		void refreshServerTimer();
	}

	function nextLevel() {
		if (!running && currentLevel < levels.length - 1) void sendTimerCommand('nextLevel');
	}

	function previousLevel() {
		if (!running && currentLevel > 0) void sendTimerCommand('previousLevel');
	}

	/** @param {number} index */
	function selectLevel(index) {
		void sendTimerCommand('selectLevel', index);
	}

	/** @param {number} index @param {'sb'|'bb'} field @param {string|number} value */
	function updateBlind(index, field, value) {
		if (levels[index]) {
			levels[index] = {
				...levels[index],
				[field]: Math.max(0, Number(value) || 0)
			};
			schedulePlayerSave();
		}
	}

	/** @param {number} index @param {string|number} value */
	function updateMinutes(index, value) {
		if (!levels[index]) return;

		levels[index] = {
			...levels[index],
			minutes: Math.max(1, Math.min(999, Number(value) || 1))
		};

		if (index === currentLevel && !running) {
			setLevel(currentLevel);
		}
		schedulePlayerSave();
	}

	function addLevel() {
		const p =
			[...levels].reverse().find((level) => !level.break) ??
			defaultLevels[defaultLevels.length - 1];

		levels.push({
			sb: p.bb,
			bb: p.bb * 2,
			minutes: p.minutes,
			game: p.game ?? games[0]
		});
		schedulePlayerSave();
	}

	/** @param {number} afterIndex */
	function addBreak(afterIndex) {
		levels.splice(afterIndex + 1, 0, {
			sb: 0,
			bb: 0,
			minutes: 15,
			break: true
		});

		if (currentLevel > afterIndex) {
			currentLevel += 1;
		}
		schedulePlayerSave();
	}

	async function randomiseSeats() {
		try {
			const response = await fetch(`/api/tournament/${venueId}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'randomiseSeats' }) });
			const result = await response.json();
			if (!response.ok) throw new Error(result.error || 'Unable to randomise seating.');
			players = result.players;
			balanceSuggestions = [];
			balanceMessage = '';
		} catch (error) { console.error('Random seating failed:', error); await loadTournament(); }
	}

	/** @param {number} index */
	function removeLevel(index) {
		if (levels.length <= 1) return;

		levels.splice(index, 1);

		if (index < currentLevel) {
			currentLevel -= 1;
		} else if (currentLevel >= levels.length) {
			currentLevel = levels.length - 1;
		}

		setLevel(currentLevel);
		schedulePlayerSave();
	}

	/** @param {number} seat */
	function seatRole(seat) {
		const sb = 2;
		const bb = 3;

		if (seat === 1) return 'BUTTON';
		if (seat === sb) return 'SB';
		if (seat === bb) return 'BB';

		return `SEAT ${seat}`;
	}

	/** @param {number} id */
	async function deletePlayer(id) {
		const player = players.find((item) => item.id === id);
		// Undo an elimination first so finishing positions and league points remain valid.
		if (!player || player.eliminated) return;
		try {
			const response = await fetch(`/api/tournament/${venueId}`, {
				method: 'POST', headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'deletePlayer', playerId: id })
			});
			const result = await response.json();
			if (!response.ok) throw new Error(result.error || 'Unable to delete player.');
			players = result.players;
			redtoothPlayers = result.redtoothPlayers ?? redtoothPlayers;
			if (Array.isArray(result.skillStandings)) skillStandings = result.skillStandings;
			balanceSuggestions = [];
			balanceMessage = '';
			rebalanceTables();
		} catch (error) {
			console.error('Player deletion failed:', error);
			await loadTournament();
		}
	}

	function addPlayerFromForm() {
		const name = newPlayerName.trim();

		if (!name) return;

		// Prevent adding the same Redtooth player more than once.
		if (
			redtoothSelectedPlayer?.redtoothId !== null &&
			redtoothSelectedPlayer?.redtoothId !== undefined
		) {
			const selectedPlayer = redtoothSelectedPlayer;

			const alreadyAdded = players.some(
				(player) => player.redtoothId === selectedPlayer.redtoothId
			);

			if (alreadyAdded) {
				newPlayerName = '';
				redtoothSearchResults = [];
				redtoothSelectedPlayer = null;
				return;
			}
		}

		// Prevent duplicate manually-entered names.
		const alreadyAddedByName = players.some(
			(player) => player.name.trim().toLowerCase() === name.toLowerCase()
		);

		if (alreadyAddedByName) {
			newPlayerName = '';
			redtoothSearchResults = [];
			redtoothSelectedPlayer = null;
			return;
		}

		addPlayer(name, redtoothSelectedPlayer);

		newPlayerName = '';
		redtoothSearchResults = [];
		redtoothSelectedPlayer = null;
	}

	function distributeAcrossTables() {
		const active = activePlayers;

		if (active.length === 0) {
			return;
		}

		const tables = Math.ceil(active.length / 8);

		const baseSize = Math.floor(active.length / tables);
		const extraPlayers = active.length % tables;

		const counts = Array.from({ length: tables }, (_, i) => baseSize + (i < extraPlayers ? 1 : 0));

		let offset = 0;

		counts.forEach((count, tableIndex) => {
			for (let seat = 1; seat <= count; seat += 1) {
				const p = active[offset++];

				p.table = tableIndex + 1;
				p.seat = seat;
			}
		});
	}

	/**
	 * @param {string} name
	 * @param {RedtoothRow | null} redtoothPlayer
	 * @param {boolean} guest
	 */
	async function addPlayer(name, redtoothPlayer = null, guest = false) {
		try {
			const response = await fetch(`/api/tournament/${venueId}`, {
				method: 'POST', headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'addPlayer', name, guest,
					redtoothId: redtoothPlayer?.redtoothId ?? null,
					redtoothGames: redtoothPlayer?.games ?? 0,
					redtoothPoints: redtoothPlayer?.points ?? 0
				})
			});
			const result = await response.json();
			if (!response.ok) throw new Error(result.error || 'Unable to add player.');
			players = [...players, result.player];
			if (Array.isArray(result.skillStandings)) skillStandings = result.skillStandings;
			nextPlayerId = result.nextPlayerId;
			// Keep existing seats stable. If adding this player exceeds a table's
			// capacity, offer a split rather than silently redistributing everyone.
			rebalanceTables();
		} catch (error) {
			console.error('Player addition failed:', error);
			await loadTournament();
		}
	}

	/**
	 * @param {string} query
	 */
	function searchRedtooth(query) {
		const value = query.trim();

		if (redtoothSearchTimer !== null) {
			clearTimeout(redtoothSearchTimer);
		}

		if (!value) {
			redtoothSearchResults = [];
			return;
		}

		redtoothSearchTimer = setTimeout(() => {
			redtoothSearchResults = searchRedtoothPlayers(redtoothPlayerDirectory, value);
		}, 120);
	}
	function startRedtoothViewTimer() {
		if (redtoothViewTimer !== null) {
			clearTimeout(redtoothViewTimer);
			redtoothViewTimer = null;
		}

		if (redtoothTransitionPaused) return;

		redtoothViewTimer = setTimeout(() => {
			redtoothShowTournament = !redtoothShowTournament;
			startRedtoothViewTimer();
		}, 30000);
	}

	function toggleRedtoothPause() {
		redtoothTransitionPaused = !redtoothTransitionPaused;

		if (redtoothTransitionPaused) {
			if (redtoothViewTimer !== null) {
				clearTimeout(redtoothViewTimer);
				redtoothViewTimer = null;
			}
		} else {
			startRedtoothViewTimer();
		}
	}

	function skipRedtoothView() {
		redtoothShowTournament = !redtoothShowTournament;

		if (!redtoothTransitionPaused) {
			startRedtoothViewTimer();
		}
	}

	/**
	 * @param {RedtoothRow} player
	 */
	function selectRedtoothPlayer(player) {
		redtoothSelectedPlayer = player;
		newPlayerName = player.name;
		redtoothSearchResults = [];

		// Selecting an existing Redtooth player immediately adds them.
		addPlayerFromForm();
	}

	/** @param {number} id @param {string} name */
	function updatePlayerName(id, name) {
		const p = players.find((x) => x.id === id);

		if (p) {
			p.name = name;
			void sendPlayerCommand('renamePlayer', id, { name });
		}
	}

	/** @param {number} id @param {'rebuys'|'topUps'} field */
	function changeEntry(id, field) {
		const p = players.find((x) => x.id === id);

		if (!p || p.eliminated) return;
		const limit = field === 'rebuys' ? maxRebuys : maxTopUps;
		if (limit > 0 && p[field] < limit) {
			p[field] += 1;
			void sendPlayerCommand('adjustPlayerEntry', id, { field, delta: 1 });
		}
	}

	/** @param {number} id @param {'rebuys'|'topUps'} field */
	function removeEntry(id, field) {
		const p = players.find((x) => x.id === id);

		if (p && p[field] > 0) {
			p[field] -= 1;
			void sendPlayerCommand('adjustPlayerEntry', id, { field, delta: -1 });
		}
	}

	/** @param {number} id */
	async function removePlayer(id) {
		const player = players.find((item) => item.id === id);
		if (!player || player.eliminated) return;

		try {
			const response = await fetch(`/api/tournament/${venueId}`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'eliminatePlayer', playerId: id })
			});
			const result = await response.json();
			if (!response.ok) throw new Error(result.error || 'Unable to eliminate player.');

			// The server returns the authoritative, fully updated tournament arrays.
			players = result.players;
			redtoothPlayers = result.redtoothPlayers ?? redtoothPlayers;
			if (Array.isArray(result.skillStandings)) skillStandings = result.skillStandings;
			eliminationEvent = result.eliminationEvent;

			const eventId = result.eliminationEvent?.id;
			if (eventId && eventId !== lastPlayedEliminationEventId) {
				lastPlayedEliminationEventId = eventId;
				if (soundEnabled && eliminationSound) {
					eliminationSound.currentTime = 0;
					eliminationSound.play().catch(() => {});
				}
			}

			rebalanceTables();
		} catch (error) {
			console.error('Player elimination failed:', error);
			await loadTournament();
		}
	}

	/** @param {number} playerId @param {number} direction */
	async function moveEliminatedPlayer(playerId, direction) {
		try {
			const response = await fetch(`/api/tournament/${venueId}`, {
				method: 'POST', headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'reorderElimination', playerId, direction })
			});
			const result = await response.json();
			if (!response.ok) throw new Error(result.error || 'Unable to reorder finishing position.');
			players = result.players;
			redtoothPlayers = result.redtoothPlayers ?? redtoothPlayers;
			if (Array.isArray(result.skillStandings)) skillStandings = result.skillStandings;
		} catch (error) {
			console.error('Elimination reorder failed:', error);
			await loadTournament();
		}
	}

	function chooseBalanceTableCount(option) {
		balanceChoiceOptions = [];
		if (!option.moves.length) { balanceMessage = ''; balanceSuggestions = []; return; }
		balanceSuggestions = option.moves;
		const currentTableCount = new Set(players.filter((player) => !player.eliminated && Number(player.table) > 0).map((player) => Number(player.table))).size;
		balanceAction = option.tableCount < currentTableCount ? 'merge' : option.tableCount > currentTableCount ? 'split' : 'move';
		balanceMessage = `Use ${option.tableCount} tables (${option.sizes})? Move ${option.moves.length} player(s) to achieve this layout.`;
		balanceChoiceOptions = [];
	}

	function rebalanceTables() {
		balanceSuggestions = [];
		balanceChoiceOptions = [];
		balanceMessage = '';
		const active = players.filter((player) => !player.eliminated && Number(player.table) > 0);
		if (!active.length) return;
		const grouped = new Map();
		for (const player of active) {
			if (!grouped.has(player.table)) grouped.set(player.table, []);
			grouped.get(player.table).push(player);
		}
		const tableIds = [...grouped.keys()].sort((a, b) => a - b);
		const counts = new Map(tableIds.map((id) => [id, grouped.get(id).length]));
		const playerCount = active.length;
		const candidateCounts = [tableIds.length > maxTables ? maxTables : tableIds.length, tableIds.length + 1].filter((count) =>
			count >= 1 && count <= maxTables &&
			Math.floor(playerCount / count) >= 5 &&
			Math.ceil(playerCount / count) <= 8
		);
		if (candidateCounts.length) {
			const options = candidateCounts.map((targetCount) => {
				const targetIds = tableIds.slice(0, Math.min(targetCount, tableIds.length));
				while (targetIds.length < targetCount) targetIds.push(Math.max(0, ...tableIds) + (targetIds.length - tableIds.length) + 1);
				const baseSize = Math.floor(playerCount / targetCount);
				const extra = playerCount % targetCount;
				const remaining = [...active].sort((a, b) => a.table - b.table || a.seat - b.seat);
				const moves = [];
				const sizes = [];
				for (let index = 0; index < targetIds.length; index += 1) {
					const target = targetIds[index];
					const targetSize = baseSize + (index < extra ? 1 : 0);
					const keep = remaining.filter((player) => Number(player.table) === target).slice(0, targetSize);
					const chosen = [...keep];
					for (const player of keep) remaining.splice(remaining.indexOf(player), 1);
					while (chosen.length < targetSize && remaining.length) chosen.push(remaining.shift());
					sizes.push(targetSize);
					chosen.forEach((player, seatIndex) => {
						if (Number(player.table) !== target || Number(player.seat) !== seatIndex + 1) moves.push({ id: player.id, name: player.name, from: Number(player.table), to: target, seat: seatIndex + 1 });
					});
				}
				return { tableCount: targetCount, sizes: sizes.join(' / '), moves };
			});
			if (options.length > 1) {
				balanceChoiceOptions = options;
				return;
			}
			if (options.length === 1) {
				if (options[0].moves.length) chooseBalanceTableCount(options[0]);
				return;
			}
			return;
		}

		// For very small fields or layouts outside the 5–8 target range, retain
		// the existing merge/split and seat-balancing behaviour.
		const requiredTables = Math.ceil(active.length / 8);
		/** @param {number} tableId @param {any[]} [plannedMoves] */
		const nextSeat = (tableId, plannedMoves = []) => {
			const occupied = new Set([...active.filter((player) => player.table === tableId).map((player) => player.seat), ...plannedMoves.filter((move) => move.to === tableId).map((move) => move.seat)]);
			for (let seat = 1; seat <= 8; seat += 1) if (!occupied.has(seat)) return seat;
			return null;
		};
		if (tableIds.length > requiredTables) {
			balanceAction = 'merge';
			const sourceTable = [...tableIds].sort((a, b) => counts.get(a) - counts.get(b))[0];
			const destinations = tableIds.filter((id) => id !== sourceTable);
			for (const player of grouped.get(sourceTable)) {
				const destination = destinations.filter((id) => counts.get(id) < 8).sort((a, b) => counts.get(a) - counts.get(b))[0];
				if (destination === undefined) break;
				const seat = nextSeat(destination, balanceSuggestions);
				if (seat === null) continue;
				balanceSuggestions.push({ id: player.id, name: player.name, from: sourceTable, to: destination, seat });
				counts.set(sourceTable, counts.get(sourceTable) - 1);
				counts.set(destination, counts.get(destination) + 1);
			}
			if (balanceSuggestions.length) balanceMessage = `Merge Table ${sourceTable} and redistribute its players?`;
			return;
		}
		if (tableIds.length < requiredTables || Math.max(...counts.values()) > 8) {
			if (tableIds.length >= maxTables) {
				balanceMessage = `This venue is limited to ${maxTables} tables. Increase Maximum tables in settings to open another table.`;
				return;
			}
			balanceAction = 'split';
			const newTable = Math.max(...tableIds) + 1;
			const targetSize = Math.ceil(active.length / requiredTables);
			let newTableCount = 0;
			while (newTableCount < targetSize) {
				const sourceTable = [...tableIds].filter((id) => counts.get(id) > targetSize).sort((a, b) => counts.get(b) - counts.get(a))[0];
				if (sourceTable === undefined) break;
				const player = [...grouped.get(sourceTable)].filter((item) => !balanceSuggestions.some((move) => move.id === item.id)).sort((a, b) => b.seat - a.seat)[0];
				if (!player) break;
				const seat = nextSeat(newTable, balanceSuggestions);
				balanceSuggestions.push({ id: player.id, name: player.name, from: sourceTable, to: newTable, seat: seat ?? newTableCount + 1 });
				counts.set(sourceTable, counts.get(sourceTable) - 1);
				newTableCount += 1;
			}
			if (balanceSuggestions.length) balanceMessage = `Open Table ${newTable} and redistribute players across the tables?`;
			return;
		}
		const largest = Math.max(...counts.values()), smallest = Math.min(...counts.values());
		if (largest - smallest > 2) {
			balanceAction = 'move';
			const working = new Map(counts), candidates = [...active].sort((a, b) => b.seat - a.seat);
			while (Math.max(...working.values()) - Math.min(...working.values()) > 2) {
				const from = [...tableIds].sort((a, b) => working.get(b) - working.get(a))[0];
				const to = [...tableIds].sort((a, b) => working.get(a) - working.get(b))[0];
				const player = candidates.find((item) => item.table === from && !balanceSuggestions.some((move) => move.id === item.id));
				if (!player || working.get(from) <= 1 || working.get(to) >= 8) break;
				const seat = nextSeat(to, balanceSuggestions);
				if (seat === null) break;
				balanceSuggestions.push({ id: player.id, name: player.name, from, to, seat });
				working.set(from, working.get(from) - 1);
				working.set(to, working.get(to) + 1);
			}
			if (balanceSuggestions.length) balanceMessage = `Move ${balanceSuggestions.length} player(s) to balance the tables?`;
		}
	}
	/** @param {number} tableNumber @param {string} name */
	async function renameTable(tableNumber, name) {
		const cleanName = String(name ?? '').trim().slice(0, 32);
		try {
			const response = await fetch(`/api/tournament/${venueId}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'renameTable', tableNumber, name: cleanName }) });
			const result = await response.json();
			if (!response.ok) throw new Error(result.error || 'Unable to rename table.');
			tableNames = result.tableNames;
		} catch (error) { console.error('Table rename failed:', error); await loadTournament(); }
	}

	async function applyBalance() {
		const appliedMoves = [...balanceSuggestions];
		if (!appliedMoves.length) return;
		try {
			const response = await fetch(`/api/tournament/${venueId}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'applyTableBalance', mode: balanceAction, moves: appliedMoves.map(({ id, from, to, seat }) => ({ id, from, to, seat })) }) });
			const result = await response.json();
			if (!response.ok) throw new Error(result.error || 'Unable to apply table balance.');
			players = result.players;
			tableMoveEvent = result.tableMoveEvent;
			balanceSuggestions = [];
			balanceMessage = '';
			balanceAction = 'move';
		} catch (error) { console.error('Table balance failed:', error); await loadTournament(); }
	}

	/** @param {number} eliminatedPlayerId @param {number} replacementPlayerId */
	async function replaceEliminatedSeat(eliminatedPlayerId, replacementPlayerId) {
		try {
			const response = await fetch(`/api/tournament/${venueId}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'replaceEliminatedSeat', eliminatedPlayerId, replacementPlayerId }) });
			const result = await response.json();
			if (!response.ok) throw new Error(result.error || 'Unable to replace seat.');
			players = result.players;
			tableMoveEvent = result.tableMoveEvent;
		} catch (error) { console.error('Seat replacement failed:', error); await loadTournament(); }
	}
	function playAlarm() {
		try {
			const AudioContextClass = window.AudioContext;

			if (!AudioContextClass) return;

			const context = new AudioContextClass();
			const nowTime = context.currentTime;

			[0, 0.3, 0.6, 0.9].forEach((offset, i) => {
				const oscillator = context.createOscillator();

				const gain = context.createGain();

				oscillator.type = 'square';
				oscillator.frequency.value = i % 2 ? 1047 : 880;

				gain.gain.setValueAtTime(0.0001, nowTime + offset);

				gain.gain.exponentialRampToValueAtTime(0.4, nowTime + offset + 0.015);

				gain.gain.exponentialRampToValueAtTime(0.0001, nowTime + offset + 0.23);

				oscillator.connect(gain);
				gain.connect(context.destination);

				oscillator.start(nowTime + offset);

				oscillator.stop(nowTime + offset + 0.24);
			});

			setTimeout(() => context.close(), 1500);
		} catch {}
	}

	/** @param {number} id */
	async function restorePlayer(id) {
		const originalPlayer = players.find((player) => player.id === id);
		if (!originalPlayer || !originalPlayer.eliminated) return;
		try {
			const response = await fetch(`/api/tournament/${venueId}`, {
				method: 'POST', headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'restorePlayer', playerId: id })
			});
			const result = await response.json();
			if (!response.ok) throw new Error(result.error || 'Unable to restore player.');
			players = result.players;
			const restoredPlayer = players.find((player) => player.id === id);
			if (!restoredPlayer) return;

			redtoothPlayers = result.redtoothPlayers ?? redtoothPlayers;
			if (Array.isArray(result.skillStandings)) skillStandings = result.skillStandings;
		} catch (error) {
			console.error('Player restoration failed:', error);
			await loadTournament();
		}
	}

	/** @param {number} index */
	function announcementTextForLevel(index) {
		const level = levels[index];

		if (!level) return '';

		if (level.break) {
			return `Break. ${level.minutes} minutes.`;
		}

		if (!mixedGames) {
			return `Next level. Blinds ${level.sb} ${level.bb}.`;
		}

		const game = level.game ?? '';

		const speechGame = game
			.replace(/\bPLO5\b/g, 'P L O five')
			.replace(/\bPLO4\b/g, 'P L O four')
			.replace(/\bNLH\b/g, 'N L H');

		return `Next level. ${speechGame}. Blinds ${level.sb} ${level.bb}.`;
	}

	function announceNextLevel() {
		if (!announcementEnabled) return;

		const i = Math.min(currentLevel + 1, levels.length - 1);
		const text = announcementTextForLevel(i);
		if (!text) return;

		announcementEvent = { id: `${Date.now()}-${i}`, text, createdAt: Date.now() };

		if (!('speechSynthesis' in window)) return;

		try {
			window.speechSynthesis.cancel();
			const utterance = new SpeechSynthesisUtterance(text);
			utterance.lang = 'en-GB';
			window.speechSynthesis.speak(utterance);
		} catch (error) {
			console.warn('Browser voice announcement failed:', error);
		}
	}

	function startClock() {
		if (clockRunning) return;

		if (clockRemaining <= 0) {
			clockRemaining = 30;
		}

		showClock = true;
		clockRunning = true;

		clockInterval = setInterval(() => {
			clockRemaining -= 1;

			if (clockRemaining <= 0) {
				clockRemaining = 0;
				stopClock();
				playAlarm();
			}
		}, 1000);
	}

	/**
	 * @param {number} index
	 */
	function addLevelAfter(index) {
		const sourceLevel = levels[index];

		const newLevel = {
			sb: sourceLevel?.sb ?? 100,
			bb: sourceLevel?.bb ?? 200,
			minutes: sourceLevel?.minutes ?? 15,
			game: sourceLevel?.game ?? games[0],
			break: false
		};

		levels.splice(index + 1, 0, newLevel);
		currentLevel = index + 1;
	}

	function stopClock() {
		clockRunning = false;

		if (clockInterval !== null) {
			clearInterval(clockInterval);
		}

		clockInterval = null;
	}

	function closeClock() {
		stopClock();

		showClock = false;
		clockRemaining = 30;
	}

	function resetClock() {
		stopClock();

		clockRemaining = 30;
		showClock = true;
	}

	/** @param {KeyboardEvent} event */
	function handleKeyboard(event) {
		// Preserve the browser's copy shortcut; only unmodified C controls the clock.
		if (event.ctrlKey && event.key.toLowerCase() === 'c') return;

		if (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement) {
			return;
		}

		if (event.code === 'Space') {
			event.preventDefault();
			toggleTimer();
		} else if (event.key.toLowerCase() === 'c') {
			event.preventDefault();

			showClock ? closeClock() : startClock();
		} else if (event.code === 'ArrowRight') {
			event.preventDefault();
			nextLevel();
		} else if (event.code === 'ArrowLeft') {
			event.preventDefault();
			previousLevel();
		} else if (event.key.toLowerCase() === 'r') {
			event.preventDefault();
			resetTimer();
		}
	}

	async function refreshDashboardStandings() {
		try {
			const response = await fetch(`/api/tournament/${venueId}?public=1`, { cache: 'no-store' });
			if (!response.ok) throw new Error('Unable to load league standings.');
			const result = await response.json();
			if (!result.ok || !result.state) throw new Error('League standings are not available.');
			dashboardStandings = Array.isArray(result.state.standings) ? result.state.standings : [];
		} catch (error) {
			console.error('Dashboard standings refresh failed:', error);
		}
	}

	async function refreshRedtooth() {
		if (redtoothWeek?.demoMode) {
			redtoothLoading = false;
			redtoothError = '';
			return;
		}
		redtoothLoading = true;
		redtoothError = '';

		try {
			const selectedVenueId = venueId;

			const response = await fetch(`/api/redtooth?venueId=${encodeURIComponent(selectedVenueId)}`);

			if (!response.ok) {
				throw new Error(`Redtooth request failed: HTTP ${response.status}`);
			}

			const data = await response.json();

			if (!data.ok) {
				throw new Error(data.error || 'Unable to load Redtooth league table.');
			}

			/*
			 * Keep locally recorded tournament results before replacing
			 * redtoothPlayers with the fresh server data.
			 */
			const localResults = new Map();

			for (const player of players) {
				if (player.redtoothId !== null && !player.guest && player.redtoothPendingPoints > 0) {
					localResults.set(player.redtoothId, {
						games: player.redtoothGames,
						points: player.redtoothPendingPoints
					});
				}
			}

			/*
			 * Load the fresh confirmed Redtooth table, then re-apply
			 * any results from the current tournament that Redtooth
			 * has not yet published.
			 */
			// New seasons can have no current rows yet. Seed the visible
			// table with last season's player directory at zero points.
			const seasonRows =
				Array.isArray(data.players) && data.players.length > 0
					? data.players
					: (data.playerDirectory ?? []).map((/** @type {RedtoothRow} */ row) => ({
							...row, position: 0, games: 0, points: 0,
							qualification: null, qualificationMarker: null
						}));
			redtoothPlayers = seasonRows.map(
				/** @param {RedtoothRow} row */
				(row) => {
					const local = row.redtoothId !== null ? localResults.get(row.redtoothId) : null;

					return {
						...row,
						localGames: local ? 1 : 0,
						localPoints: local?.points ?? 0,
						pendingPoints: local?.points ?? 0
					};
				}
			);

			redtoothPlayerDirectory = data.playerDirectory ?? redtoothPlayers;

			redtoothFetchedAt = data.fetchedAt;

			/*
			 * Reconcile registered players against the refreshed
			 * Redtooth table.
			 */
			for (const player of players) {
				if (player.redtoothId === null || player.guest) {
					continue;
				}

				const row = redtoothPlayers.find((item) => item.redtoothId === player.redtoothId);

				if (!row) {
					continue;
				}

				const pendingPoints = player.redtoothPendingPoints ?? 0;

				/*
				 * Redtooth's current server total does not include the
				 * local tournament result yet.
				 */
				const previousConfirmedPoints = player.redtoothPoints - pendingPoints;

				const serverHasCaughtUp =
					pendingPoints > 0 && row.points >= previousConfirmedPoints + pendingPoints;

				if (serverHasCaughtUp) {
					player.redtoothPoints = row.points;
					player.redtoothGames = row.games;
					player.redtoothPendingPoints = 0;
					player.redtoothConfirmed = true;

					redtoothPlayers = redtoothPlayers.map((item) =>
						item.redtoothId === player.redtoothId
							? {
									...item,
									localGames: 0,
									localPoints: 0,
									pendingPoints: 0
								}
							: item
					);
				} else {
					/*
					 * Redtooth has not caught up yet. Keep the local
					 * result visible on top of the confirmed server total.
					 */
					player.redtoothConfirmed = true;

					redtoothPlayers = redtoothPlayers.map((item) =>
						item.redtoothId === player.redtoothId
							? {
									...item,
									localGames: pendingPoints > 0 ? 1 : 0,
									localPoints: pendingPoints,
									pendingPoints
								}
							: item
					);
				}
			}
			await saveTournament();
		} catch (error) {
			console.error('Redtooth refresh failed:', error);

			redtoothError =
				error instanceof Error ? error.message : 'Unable to load Redtooth league table.';
		} finally {
			redtoothLoading = false;
		}
	}


	function tournamentSnapshot() {
		return {
			players, nextPlayerId, redtoothPlayers
		};
	}



	async function selectRedtoothWeek(week) {
		const response = await fetch(`/api/tournament/${venueId}`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action: 'selectRedtoothWeek', week })
		});
		const result = await response.json();
		if (!response.ok || !result.ok) throw new Error(result.error || 'Unable to save the selected Redtooth week.');
		redtoothWeek = result.redtoothWeek;
		if (redtoothWeek?.demoMode) {
			redtoothPlayers = [];
			redtoothError = '';
		}
		weeklyWorkflowDismissed = false;
	}

	async function loadTournament() {
		const response = await fetch(`/api/tournament/${venueId}`);
		if (!response.ok) throw new Error('Unable to load this venue tournament.');
		const { state } = await response.json();
		const responseReceivedAt = Date.now();
		if (!state) throw new Error('The server returned no tournament data.');
		redtoothWeek = state.redtoothWeek ?? null;
		void refreshDashboardStandings();
		if (Number.isFinite(Number(state.serverNow))) serverClockOffsetMs = Number(state.serverNow) - responseReceivedAt;
		levelEndsAt = state.running ? Number(state.levelEndsAt) || 0 : 0;
		if (Array.isArray(state.levels) && state.levels.length) levels = state.levels;
		if (Array.isArray(state.players)) players = state.players;
		nextPlayerId = state.nextPlayerId ?? players.reduce((max, player) => Math.max(max, player.id), 0) + 1;
		currentLevel = Math.min(state.currentLevel ?? 0, levels.length - 1);
		levelDurationMs = state.levelDurationMs ?? levels[currentLevel].minutes * 60000;
		remainingMs = state.remainingMs ?? levelDurationMs;
		running = Boolean(state.running);
		soundEnabled = state.soundEnabled ?? true;
		announcementEnabled = state.announcementEnabled ?? true;
		maxRebuys = Math.max(0, Number(state.maxRebuys ?? 0));
		maxTopUps = Math.max(0, Number(state.maxTopUps ?? 0));
		maxTables = Math.max(1, Math.min(30, Number(state.maxTables ?? 10) || 10));
		buyInAmount = state.buyInAmount ?? 5;
		tournamentStarted = Boolean(state.tournamentStarted || state.running || players.some((player) => player.eliminated));
		mixedGames = Boolean(state.mixedGames);
		if (Array.isArray(state.redtoothPlayers)) redtoothPlayers = state.redtoothWeek?.demoMode ? [] : state.redtoothPlayers;
		skillStandings = Object.values(state.skillRatings ?? {}).map((rating) => ({ ...rating, rating: Math.max(0, Number(rating.mu) - 3 * Number(rating.sigma)), provisional: Number(rating.games) < 5 })).sort((a, b) => b.rating - a.rating).map((row, index) => ({ ...row, position: index + 1 }));
		eliminationEvent = state.eliminationEvent ?? null;
		// Treat the event already stored at page load as historical; never replay it after refresh.
		lastPlayedEliminationEventId = eliminationEvent?.id ?? '';
		announcementEvent = state.announcementEvent ?? null;
		tableMoveEvent = state.tableMoveEvent ?? null;
		tableNames = state.tableNames && typeof state.tableNames === 'object' ? state.tableNames : {};
		// Installed PWAs can retain a generic "Venue <id>" name in their manifest
		// start_url. Treat that as a placeholder so it cannot overwrite the real
		// venue name already saved with the tournament.
		const requestedVenueName = new URLSearchParams(window.location.search).get('name')?.trim() || '';
		const savedVenueName = String(state.venueName || '').trim();
		let selectedVenueName = '';
		try {
			selectedVenueName = localStorage.getItem(`poker-venue-name:${venueId}`)?.trim() || '';
		} catch {
			// Continue with the URL and saved tournament data.
		}
		const hasRequestedVenueName = Boolean(requestedVenueName) && !/^Venue\s+\d+$/i.test(requestedVenueName);
		const hasSelectedVenueName = Boolean(selectedVenueName) && !/^Venue\s+\d+$/i.test(selectedVenueName);
		const hasSavedVenueName = Boolean(savedVenueName) && !/^Venue\s+\d+$/i.test(savedVenueName);
		venueName = hasRequestedVenueName
			? requestedVenueName
			: hasSelectedVenueName
				? selectedVenueName
				: hasSavedVenueName
					? savedVenueName
					: 'Poker tournament';
		if (venueName !== 'Poker tournament') {
			try {
				localStorage.setItem(`poker-venue-name:${venueId}`, venueName);
			} catch {
				// The venue name remains available in app state for this session.
			}
		}
		redtoothSelectedVenue = { venueid: venueId, venuename: venueName, address1: '', address2: '', town: '', county: '', postcode: '', gamenight: '', distanceMiles: 0, active: '', lat: 0, lng: 0 };
		levelStartedAt = now() - (levelDurationMs - remainingMs);
		lastSavedSnapshot = JSON.stringify(tournamentSnapshot());
		lastSavedLevelsSnapshot = JSON.stringify(levels);
		lastSavedSettingsSnapshot = JSON.stringify({ soundEnabled, announcementEnabled, buyInAmount, maxRebuys, maxTopUps, maxTables, mixedGames, tableNames, venueName });
		lastSavedRedtoothSnapshot = JSON.stringify({ players: players.map((player) => ({ id: player.id, redtoothId: player.redtoothId, redtoothGames: player.redtoothGames, redtoothPoints: player.redtoothPoints, redtoothPendingPoints: player.redtoothPendingPoints, redtoothConfirmed: player.redtoothConfirmed })), redtoothPlayers });
		if (running) {
			tournamentMode = currentBlinds?.break ? 'break' : 'play';
			frame = requestAnimationFrame(syncTimer);
		}
	}

	async function saveTournament() {
		// Never persist the empty client defaults while the saved tournament is loading.
		if (!tournamentLoaded) return;
		if (savingTournament) {
			savePending = true;
			return;
		}
		savingTournament = true;
		try {
			const snapshot = tournamentSnapshot();
			const serialised = JSON.stringify(snapshot);
			const settings = { soundEnabled, announcementEnabled, buyInAmount, maxRebuys, maxTopUps, maxTables, mixedGames, tableNames, venueName };
			const settingsSerialised = JSON.stringify(settings);
			const redtoothState = {
				players: players.map((player) => ({
					id: player.id,
					redtoothId: player.redtoothId,
					redtoothGames: player.redtoothGames,
					redtoothPoints: player.redtoothPoints,
					redtoothPendingPoints: player.redtoothPendingPoints,
					redtoothConfirmed: player.redtoothConfirmed
				})),
				redtoothPlayers
			};
			const redtoothSerialised = JSON.stringify(redtoothState);
			if (!lastSavedSnapshot) {
				const response = await fetch(`/api/tournament/${venueId}`, {
					method: 'PUT',
					headers: { 'content-type': 'application/json' },
					body: serialised
				});
				if (!response.ok) throw new Error('Unable to save tournament settings.');
				lastSavedSnapshot = serialised;
			}
			const levelsSerialised = JSON.stringify(levels);
			if (levelsSerialised !== lastSavedLevelsSnapshot) {
				const response = await fetch(`/api/tournament/${venueId}`, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ action: 'saveLevels', levels, currentLevel })
				});
				const result = await response.json();
				if (!response.ok || !result?.levels) throw new Error(result?.error || 'Unable to save blind structure.');
				lastSavedLevelsSnapshot = levelsSerialised;
				if (JSON.stringify(levels) === levelsSerialised) {
					levels = result.levels;
					currentLevel = result.state.currentLevel;
					levelDurationMs = result.state.levelDurationMs;
					remainingMs = result.state.remainingMs;
					running = Boolean(result.state.running);
					levelEndsAt = running ? Number(result.state.levelEndsAt) || 0 : 0;
					if (Number.isFinite(Number(result.state.serverNow))) serverClockOffsetMs = Number(result.state.serverNow) - Date.now();
					levelStartedAt = now() - (levelDurationMs - remainingMs);
				}
			}
			if (settingsSerialised !== lastSavedSettingsSnapshot) {
				const response = await fetch(`/api/tournament/${venueId}`, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ action: 'saveSettings', settings })
				});
				if (!response.ok) throw new Error('Unable to save tournament settings.');
				lastSavedSettingsSnapshot = settingsSerialised;
			}
			if (redtoothSerialised !== lastSavedRedtoothSnapshot) {
				const response = await fetch(`/api/tournament/${venueId}`, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ action: 'saveRedtoothState', ...redtoothState })
				});
				if (!response.ok) throw new Error('Unable to save Redtooth state.');
				lastSavedRedtoothSnapshot = redtoothSerialised;
			}
		} catch (error) {
			console.error('Tournament save failed:', error);
		} finally {
			savingTournament = false;
			if (savePending) {
				savePending = false;
				void saveTournament();
			}
		}
	}

function openDisplay() {
		window.open(`/${venueId}/display`, '_blank', 'noopener,noreferrer');
	}

function startCasting() {
    const receiverId = import.meta.env.VITE_CAST_RECEIVER_APP_ID;
    const namespace = 'urn:x-cast:com.miiiike.poker';

    if (!window.cast?.framework) {
        castStatus = 'Google Cast is unavailable in this browser.';
        return;
    }

    if (!receiverId) {
        castStatus = 'Configure VITE_CAST_RECEIVER_APP_ID.';
        return;
    }

    const context = window.cast.framework.CastContext.getInstance();

    context.setOptions({
        receiverApplicationId: receiverId,
        autoJoinPolicy: window.chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED
    });

    context.requestSession()
        .then(() => {
            const session = context.getCurrentSession();

            if (!session) {
                throw new Error('Cast session was not created.');
            }

            return session.sendMessage(namespace, {
                venueId: String(venueId)
            });
        })
        .then(() => {
            castStatus = 'Connected to TV.';
            console.log('Poker Cast message sent successfully.');
        })
        .catch(/** @param {unknown} error */ (error) => {
            console.error('Chromecast connection failed:', error);
            castStatus = 'Unable to connect to Chromecast.';
        });
}

	async function resetTournament() {
		const confirmed = window.confirm(
			'Reset this tournament? This will clear all players and game results, and reset the timer. Your venue settings and Redtooth league standings will be kept.'
		);

		if (!confirmed) return;

		await sendTimerCommand('pause');

		if (transitionTimer !== null) {
			clearTimeout(transitionTimer);
			transitionTimer = null;
		}


		closeClock();
		const resetResponse = await fetch(`/api/tournament/${venueId}`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action: 'resetTournament' })
		});
		const resetResult = await resetResponse.json();
		if (!resetResponse.ok) throw new Error(resetResult.error || 'Unable to reset tournament state.');
		players = [];
		redtoothWeek = null;
		weeklyWorkflowDismissed = false;
		tournamentStarted = false;
		nextPlayerId = 1;
		newPlayerName = '';
		redtoothSearchResults = [];
		redtoothSelectedPlayer = null;
		currentLevel = 0;
		levelDurationMs = resetResult.state.levelDurationMs;
		remainingMs = resetResult.state.remainingMs;
		running = false;
		levelStartedAt = now();
		levelEndsAt = 0;
		setLevel(0);
		tournamentMode = 'paused';
		eliminationEvent = null;
		announcementEvent = null;
		tableMoveEvent = null;
		balanceSuggestions = [];
		balanceMessage = '';
		redtoothShowTournament = false;
		activeTab = 'timer';

		// Keep redtoothPlayers intact so the league table remains visible on the TV.
		lastSavedSnapshot = '';
		lastSavedLevelsSnapshot = JSON.stringify(levels);
		lastSavedRedtoothSnapshot = JSON.stringify({ players: [], redtoothPlayers });
		await saveTournament();
	}

	function clearRedtoothSelection() {
		redtoothSelectedPlayer = null;
	}

	async function installApp() {
		if (installPrompt) {
			const promptEvent = installPrompt;
			installPrompt = null;
			await promptEvent.prompt();
			const choice = await promptEvent.userChoice;
			if (choice?.outcome === 'accepted') {
				installStatus = 'Installation started. Open the venue app from your Home Screen when it is ready.';
				installGateComplete = true;
			} else {
				installStatus = 'Installation was cancelled. Install the venue app to continue.';
			}
			return;
		}
		installStatus = /iphone|ipad|ipod/i.test(navigator.userAgent)
			? 'In Safari, tap Share, choose Add to Home Screen, then open the new venue icon.'
			: 'Open your browser menu and choose Install app or Add to Home Screen.';
	}

	function confirmHomeScreenInstall() {
		// iOS does not expose a reliable event confirming a Home Screen shortcut.
		if (dontAskInstallAgain) {
			window.localStorage.setItem(`stacks-skip-install-gate-${venueId}`, 'true');
		}
		installGateComplete = true;
	}

	/** @param {Event} event */
	function handleBeforeInstallPrompt(event) {
		event.preventDefault();
		installPrompt = /** @type {Event & { prompt: () => void, userChoice: Promise<{ outcome: string }> }} */ (event);
		installStatus = '';
	}

	function addGuestPlayer() {
		const name = newPlayerName.trim();

		if (!name) return;

		addPlayer(name, null, true);
		newPlayerName = '';
		redtoothSelectedPlayer = null;
		redtoothSearchResults = [];
	}

	onMount(() => {
		keepScreenAwake = window.localStorage.getItem('poker-keep-screen-awake') !== 'false';
		window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
		window.addEventListener('appinstalled', () => {
			appInstalled = true;
			installGateComplete = true;
			installPrompt = null;
			installStatus = 'App installed.';
		});
		appInstalled = window.matchMedia('(display-mode: standalone)').matches || /** @type {Navigator & { standalone?: boolean }} */ (window.navigator).standalone === true;
		dontAskInstallAgain = window.localStorage.getItem(`stacks-skip-install-gate-${venueId}`) === 'true';
		installGateComplete = appInstalled || dontAskInstallAgain;
		navigator.serviceWorker?.register('/service-worker.js').catch((error) => {
			console.error('Service worker registration failed:', error);
		});
		eliminationSound = new Audio(
			'https://www.myinstants.com/media/sounds/fortnite-death-sound-not-knockout.mp3'
		);
		eliminationSound.volume = 0.8;
		const query = new URLSearchParams(window.location.search);
		venueName = query.get('name') || 'Poker tournament';
		redtoothSelectedVenue = { venueid: venueId, venuename: venueName, address1: '', address2: '', town: '', county: '', postcode: '', gamenight: '', distanceMiles: 0, active: '', lat: 0, lng: 0 };
		window.__onGCastApiAvailable = (available) => { if (!available) castStatus = 'Google Cast API unavailable.'; };
		const castScript = document.createElement('script');
		castScript.src = 'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1';
		document.head.appendChild(castScript);
		loadTournament()
			.then(() => {
				tournamentLoaded = true;
				tournamentLoadError = '';
				installStateChecked = true;
				if (!redtoothWeek?.demoMode) void refreshRedtooth();
			})
			.catch((error) => {
				console.error('Tournament load failed:', error);
				tournamentLoadError = error instanceof Error ? error.message : 'Unable to load this tournament.';
				installStateChecked = true;
			});
		// Periodically flush pending player/settings changes. The timer is
		// independent and remains anchored to the server's levelEndsAt timestamp.
		syncInterval = setInterval(() => {
			saveTournament();
		}, 15000);
		tournamentEvents = new EventSource(`/api/tournament/${venueId}/events`);
		tournamentEvents.onmessage = (event) => {
			if (!tournamentLoaded) return;
			try { if (JSON.parse(event.data)?.type !== 'update') return; } catch { return; }
			if (eventRefreshPending || savingTournament || playerSaveTimer !== null) return;
			eventRefreshPending = true;
			void loadTournament()
				.catch((error) => console.warn('Live tournament refresh failed:', error))
				.finally(() => { eventRefreshPending = false; });
		};
		startRedtoothViewTimer();
		const handleVisibilityChange = async () => {
			if (document.visibilityState === 'visible') {
				// The server derives the correct level from wall-clock time, so
				// the director catches up after the browser has throttled its tab.
				try {
					const response = await fetch(`/api/tournament/${venueId}?public=1`, { cache: 'no-store' });
					const result = await response.json();
					const state = result?.state;
					if (response.ok && result.ok && state) {
						currentLevel = Math.min(Number(state.currentLevel) || 0, levels.length - 1);
						levelDurationMs = Math.max(1, Number(levels[currentLevel]?.minutes) || 1) * 60_000;
						remainingMs = Math.max(0, Number(state.remainingMs) || 0);
						running = Boolean(state.running);
						tournamentStarted = Boolean(state.tournamentStarted);
						announcementEvent = state.announcementEvent ?? announcementEvent;
						levelEndsAt = running ? Number(state.levelEndsAt) || 0 : 0;
						if (Number.isFinite(Number(state.serverNow))) serverClockOffsetMs = Number(state.serverNow) - Date.now();
						levelStartedAt = now() - (levelDurationMs - remainingMs);
						if (frame !== null) cancelAnimationFrame(frame);
						lastTimerRenderAt = 0;
			frame = running ? requestAnimationFrame(syncTimer) : null;
						tournamentMode = running ? (currentBlinds?.break ? 'break' : 'play') : 'paused';
					}
				} catch (error) {
					console.warn('Unable to catch up tournament timer:', error);
					if (running) {
						remainingMs = Math.max(0, (levelEndsAt > 0 ? levelEndsAt - (Date.now() + serverClockOffsetMs) : levelStartedAt + levelDurationMs - now()));
						if (remainingMs <= 0) finishLevel();
						else {
							if (frame !== null) cancelAnimationFrame(frame);
							frame = requestAnimationFrame(syncTimer);
						}
					}
				}
			}
			if (document.visibilityState === 'visible') {
				await refreshServerTimer();
				void updateScreenWakeLock();
			}
			saveTournament();
		};
		window.addEventListener('keydown', handleKeyboard);
		document.addEventListener('visibilitychange', handleVisibilityChange);

		return () => {
			window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
			window.removeEventListener('keydown', handleKeyboard);
			document.removeEventListener('visibilitychange', handleVisibilityChange);
			if (syncInterval !== null) clearInterval(syncInterval);
			if (screenWakeLock) { const lock = screenWakeLock; screenWakeLock = null; void lock.release().catch(() => {}); }
			tournamentEvents?.close();
			if (playerSaveTimer !== null) {
				clearTimeout(playerSaveTimer);
				playerSaveTimer = null;
			}
			if (redtoothViewTimer !== null) {
				clearInterval(redtoothViewTimer);
				redtoothViewTimer = null;
			}
			if (frame !== null) {
				cancelAnimationFrame(frame);
			}

			if (transitionTimer !== null) {
				clearTimeout(transitionTimer);
			}

			if (clockInterval !== null) {
				clearInterval(clockInterval);
			}

		};
	});

	async function logoutTd() {
		try {
			await fetch('/api/td/login', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ logout: true })
			});
		} finally {
			window.location.assign('/');
		}
	}
</script>

<svelte:head>
	<title>{[venueName, redtoothWeek?.label].filter((part) => typeof part === 'string' && part.trim()).join(' - ') || `Poker - ${venueName}`}</title>
	<meta name="description" content="Mixed poker tournament timer, table manager and payouts" />
	<meta name="theme-color" content="#171719" />
	<link rel="manifest" href={`/${venueId}/manifest.webmanifest?name=${encodeURIComponent(venueName)}`} />
	<link rel="preconnect" href="https://fonts.googleapis.com" />
	<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin="anonymous" />
	<link href="https://fonts.googleapis.com/css2?family=League+Spartan:wght@400;800&display=swap" rel="stylesheet" />
	<link rel="icon" href="/poker-app-icon.svg" type="image/svg+xml" />
	<link rel="apple-touch-icon" href="/poker-app-icon.svg" />
	<meta name="apple-mobile-web-app-capable" content="yes" />
	<meta name="apple-mobile-web-app-title" content={venueName} />
	<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
</svelte:head>

{#if !installStateChecked}
	<div class="install-gate-loading" role="status">Preparing {venueName}…</div>
{:else if !installGateComplete}
	<main class="install-gate">
		<section class="install-gate-card">
			<h1 class="install-gate-brand"><span class="install-gate-wordmark">STACKS</span><span class="install-gate-venue">for {venueName}</span></h1>
			<p class="install-gate-copy">Add this venue's poker app to your Home Screen for quick access. It will open directly to {venueName}.</p>
			{#if installPrompt}
				<button class="install-gate-primary" type="button" onclick={installApp}>Install {venueName}</button>
			{:else if /iphone|ipad|ipod/i.test(typeof navigator !== 'undefined' ? navigator.userAgent : '')}
				<ol class="install-gate-steps">
					<li>Open this page in <strong>Safari</strong>.</li>
					<li>Tap the <strong>Share</strong> button.</li>
					<li>Choose <strong>Add to Home Screen</strong>, then tap Add.</li>
				</ol>
				<button class="install-gate-primary" type="button" onclick={confirmHomeScreenInstall}>I've added it — continue</button>
			{:else}
				<p class="install-gate-copy">Use your browser's menu and choose <strong>Install app</strong> or <strong>Add to Home Screen</strong>.</p>
				<button class="install-gate-primary" type="button" onclick={installApp}>Show install instructions</button>
				<button class="install-gate-secondary" type="button" onclick={confirmHomeScreenInstall}>I've installed it — continue</button>
			{/if}
			<label class="install-gate-skip-option"><input type="checkbox" bind:checked={dontAskInstallAgain} /> <span>Do not ask me again</span></label>
			{#if installStatus}<p class="install-gate-status" role="status">{installStatus}</p>{/if}
			<a class="install-gate-back" href="/" onclick={(event) => { event.preventDefault(); void logoutTd(); }}>Log out</a>
		</section>
	</main>
{:else}
<div class="app" class:mode-play={running && !currentBlinds?.break} class:mode-break={running && currentBlinds?.break} class:mode-paused={!running}>
	{#if tournamentLoaded && !weeklyWorkflowDismissed && (showHistoricalLeagueEditor || !redtoothWeek || (activePlayerCount <= 1 && players.length > 0))}
		<WeeklyResultsWorkflow
			{venueId}
			{venueName}
			players={tournamentResults}
			{payouts}
			selectedWeek={redtoothWeek}
			startInHistoryMode={showHistoricalLeagueEditor}
			onSelectWeek={selectRedtoothWeek}
			onClose={() => { weeklyWorkflowDismissed = true; showHistoricalLeagueEditor = false; }}
		/>
	{/if}
	{#if !tournamentLoaded}
		<div class="tournament-loading" role="status" aria-live="polite">
			<div class="loading-spinner" aria-hidden="true"></div>
			<strong>{tournamentLoadError ? 'Unable to load tournament' : 'Loading tournament'}</strong>
			<span>{tournamentLoadError || 'Restoring players, blinds and timer…'}</span>
			{#if tournamentLoadError}
				<button type="button" onclick={() => {
					tournamentLoadError = '';
					void loadTournament().then(() => {
						tournamentLoaded = true;
						void refreshRedtooth();
					}).catch((error) => {
						tournamentLoadError = error instanceof Error ? error.message : 'Unable to load this tournament.';
					});
				}}>Retry</button>
			{/if}
		</div>
	{:else}
	<header class="header">
		<div class="header-actions" aria-label="Tournament actions">
			<button class="sound icon-action" type="button" onclick={logoutTd} aria-label="Sign out" title="Sign out">
				<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 17l5-5-5-5M15 12H3"/><path d="M12 3h6a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-6"/></svg>
			</button>
			{#if !appInstalled}
				<button class="install-app-button" type="button" onclick={installApp} aria-label="Install poker app">Install app</button>
			{/if}
			<button class="sound icon-action" type="button" onclick={startCasting} aria-label="Cast to TV" title="Cast to TV">
				<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 16.1a5.9 5.9 0 0 1 5.9 5.9"/><path d="M2 11a11 11 0 0 1 11 11"/><path d="M2 6a16 16 0 0 1 16 16"/><path d="M22 18V5a2 2 0 0 0-2-2H4"/></svg>
			</button>
			<button class="sound icon-action" type="button" onclick={enableBlindNotifications} aria-label="Enable blind alerts" title="Enable blind alerts">
				<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9"/><path d="M10 21h4"/></svg>
			</button>
			<button class="sound icon-action" type="button" onclick={openDisplay} aria-label="Open display" title="Open display">
				<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8m-4-4v4"/></svg>
			</button>
			<button class="clock-button icon-action" type="button" onclick={() => (showClock ? closeClock() : startClock())} aria-label="Call the clock" title="Call the clock">
				<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="13" r="8"/><path d="M12 9v4l2 2M5 3 2 6m17-3 3 3M12 2v3"/></svg>
			</button>
			<button class="sound icon-action" type="button" onclick={() => (showSettings = true)} aria-label="Tournament settings" title="Tournament settings" aria-haspopup="dialog" aria-expanded={showSettings}>
				<Settings size={20} strokeWidth={1.8} />
			</button>
			{#if notificationStatus}<span class="cast-status">{notificationStatus}</span>{/if}
			{#if castStatus}<span class="cast-status">{castStatus}</span>{/if}
		</div>
		{#if installStatus}<p class="install-app-status" role="status">{installStatus}</p>{/if}
	</header>

	<nav class="tabs icon-tabs" aria-label="Tournament sections">
		<button class:active={activeTab === 'dashboard'} type="button" aria-label="Dashboard" title="Dashboard" aria-current={activeTab === 'dashboard' ? 'page' : undefined} onclick={() => (activeTab = 'dashboard')}>
			<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="8" height="8" rx="1"/><rect x="14" y="3" width="7" height="5" rx="1"/><rect x="14" y="11" width="7" height="10" rx="1"/><rect x="3" y="14" width="8" height="7" rx="1"/></svg>
		</button>
		<button class:active={activeTab === 'timer'} type="button" aria-label="Timer" title="Timer" aria-current={activeTab === 'timer' ? 'page' : undefined} onclick={() => (activeTab = 'timer')}>
			<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="13" r="8"/><path d="M12 9v4l2 2M9 2h6m-3 0v3"/></svg>
		</button>
		<button class:active={activeTab === 'tables'} type="button" aria-label="Seating" title="Seating" aria-current={activeTab === 'tables' ? 'page' : undefined} onclick={() => (activeTab = 'tables')}>
			<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>
		</button>
		<button class:active={activeTab === 'setup'} type="button" aria-label="Players" title="Players" aria-current={activeTab === 'setup' ? 'page' : undefined} onclick={() => (activeTab = 'setup')}>
			<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="10" cy="7" r="4"/><path d="M20 8v6m3-3h-6"/></svg>
		</button>
		<button class:active={activeTab === 'blindlevels'} type="button" aria-label="Blind levels" title="Blind levels" aria-current={activeTab === 'blindlevels' ? 'page' : undefined} onclick={() => (activeTab = 'blindlevels')}>
			<ClockArrowUp size={21} strokeWidth={1.8} />
		</button>
		<button class:active={activeTab === 'payouts'} type="button" aria-label="Payouts" title="Payouts" aria-current={activeTab === 'payouts' ? 'page' : undefined} onclick={() => (activeTab = 'payouts')}>
			<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20"/><path d="M6 15h2m8 0h2"/></svg>
		</button>
	</nav>


	<main>
		{#if activeTab === 'dashboard'}
			<section class="home-dashboard">
				<div class="home-dashboard-heading">
					<div>
						<span class="home-eyebrow">DASHBOARD</span>
						<h1>{venueName}</h1>
					</div>
				</div>

				<div class="home-dashboard-grid">
					<div class="home-dashboard-controls">
						<section class="home-control-card">
							<div class="home-control-main">
								<div>
									<span class="home-eyebrow">TOURNAMENT</span>
									<h2>{!tournamentStarted ? 'Not started' : running ? 'Tournament live' : 'Timer paused'}</h2>
								</div>
								<span class="home-status" class:status-live={running} class:status-paused={tournamentStarted && !running}>
									<span></span>{!tournamentStarted ? 'READY' : running ? 'LIVE' : 'PAUSED'}
								</span>
							</div>
							<button class="home-primary-action" type="button" onclick={() => (activeTab = 'timer')}>
								{!tournamentStarted ? 'Open tournament setup' : 'Return to tournament'} <span>→</span>
							</button>
						</section>

						<section class="home-control-card home-league-card">
							<div class="home-control-main">
								<div>
									<span class="home-eyebrow">REDTOOTH LEAGUE</span>
									<h2>{redtoothWeek?.demoMode ? 'Demo mode' : redtoothWeek?.label || 'No week selected'}</h2>
									<p>{redtoothWeek?.demoMode ? 'This tournament will not submit league results.' : redtoothWeek ? 'A Redtooth week is selected for this tournament.' : 'Select a week to record this tournament in the league.'}</p>
								</div>
							</div>
							<button class="home-secondary-action" type="button" onclick={() => { weeklyWorkflowDismissed = false; showHistoricalLeagueEditor = false; }}>
								{redtoothWeek ? 'Change week' : 'Select week'} <span>→</span>
							</button>
						</section>
					</div>

					<section class="home-control-card home-standings-card">
						<div class="home-standings-heading">
							<div>
								<span class="home-eyebrow">CURRENT STANDINGS</span>
								<h2>Redtooth leaderboard</h2>
							</div>
							{#if redtoothFetchedAt}
								<span class="home-updated">Updated {new Date(redtoothFetchedAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}</span>
							{/if}
						</div>
						{#if dashboardStandings.length}
							<div class="home-standings-table-wrap">
								<table class="home-standings-table">
									<thead><tr><th scope="col">#</th><th scope="col">Player</th><th scope="col">Games</th><th scope="col">Points</th></tr></thead>
									<tbody>
										{#each dashboardStandings as row}
											<tr>
												<td>{row.position}</td>
												<td>
													{#if row.redtoothId}
														<a class="home-standing-name home-standing-link" href={`/${venueId}/${row.redtoothId}`}>{row.name}</a>
													{:else}
														<span class="home-standing-name">{row.name}</span>
													{/if}
													{#if row.qualification}<span class="home-qualification">{row.qualification === 'regional' ? 'Regional' : 'Playoff'}</span>{/if}
												</td>
												<td>{row.games}</td>
												<td class="home-standing-points">{row.points}</td>
											</tr>
										{/each}
									</tbody>
								</table>
							</div>
						{:else}
							<p class="home-standings-message">Waiting for league standings…</p>
						{/if}
					{#if skillStandings.length}
						<section class="home-control-card home-skill-card">
							<div class="home-standings-heading"><div><span class="home-eyebrow">STACKS SKILL</span><h2>Skill ratings</h2></div><span class="home-updated">TrueSkill-based · {skillStandings.length} players</span></div>
							<div class="home-standings-table-wrap"><table class="home-standings-table"><thead><tr><th scope="col">#</th><th scope="col">Player</th><th scope="col">Rating</th><th scope="col">Games</th></tr></thead><tbody>{#each skillStandings.slice(0, 10) as row}<tr><td>{row.position}</td><td><span class="home-standing-name">{row.name}</span>{#if row.provisional}<span class="home-qualification">Provisional</span>{/if}</td><td class="home-standing-points">{Math.round(row.rating)}</td><td>{row.games}</td></tr>{/each}</tbody></table></div>
						</section>
					{/if}
					</section>
				</div>
			</section>
		{:else if activeTab === 'timer'}
			<section
				class="director-dashboard"
				onscroll={(event) => {
					const fullProgress = event.currentTarget.querySelector('.director-sticky-timer .director-progress');
					if (!fullProgress) return;
					// The compact overlay's progress bar sits 75px from the viewport top:
					// 8px top padding + 62px timer + 5px progress margin.
					// Switch when the full-size progress bar reaches that same position.
					const progressTop = fullProgress.getBoundingClientRect().top;
					const alignedTop = 75;
					const hysteresis = 8;
					timerCompact = timerCompact
						? progressTop < alignedTop + hysteresis
						: progressTop <= alignedTop;
				}}
			>
				<div class="director-sticky-timer">
				<div class="director-level-bar">
					<button class="level-arrow" aria-label="Previous blind level" onclick={previousLevel} disabled={running || currentLevel === 0}>◀</button>
					<button class="level-main" onclick={toggleTimer} aria-label={running ? 'Pause tournament timer' : 'Resume tournament timer'}>
						<span class="director-eyebrow">LEVEL {currentLevel + 1} OF {levels.length} · {running ? 'RUNNING' : 'PAUSED'}</span>
						<span class="director-clock">{formattedTime}</span>
						{#if currentBlinds?.break}
							<strong>BREAK</strong>
							<span class="director-blinds">{currentBlinds.minutes} MINUTES</span>
						{:else}
							{#if mixedGames}<strong>{currentBlinds?.game}</strong>{/if}
							<span class="director-blinds">{currentBlinds?.sb} / {currentBlinds?.bb}</span>
						{/if}
						<span class="director-hint">TAP TO {running ? 'PAUSE' : 'START'}</span>
					</button>
					<button class="level-arrow" aria-label="Next blind level" onclick={nextLevel} disabled={running || currentLevel >= levels.length - 1}>▶</button>
				</div>
				<div class="director-progress"><div
					class:progress-paused={!running}
					class:progress-break={running && currentBlinds?.break}
					class:progress-ending={running && displaySeconds <= 10}
					style={`width:${progress}%`}
				></div></div>
				<div class="director-level-context">
					<span>PREVIOUS: {#if previousBlinds}{previousBlinds.break ? 'BREAK' : `${previousBlinds.sb} / ${previousBlinds.bb}`}{:else}—{/if}</span>
					<span>NEXT: {#if nextBlinds}{nextBlinds.break ? 'BREAK' : `${nextBlinds.sb} / ${nextBlinds.bb}`}{:else}—{/if}</span>
				</div>
				</div>
				{#if timerCompact}
					<div class="director-compact-overlay" transition:fly={{ y: -18, duration: 180 }}>
						<div class="director-level-bar">
							<button class="level-arrow" aria-label="Previous blind level" onclick={previousLevel} disabled={running || currentLevel === 0}>◀</button>
							<button class="level-main" onclick={toggleTimer} aria-label={running ? 'Pause tournament timer' : 'Resume tournament timer'}>
								<span class="director-clock">{formattedTime}</span>
								{#if currentBlinds?.break}
									<strong>BREAK</strong>
									<span class="director-blinds">{currentBlinds.minutes} MINUTES</span>
								{:else}
									{#if mixedGames}<strong>{currentBlinds?.game}</strong>{/if}
									<span class="director-blinds">{currentBlinds?.sb} / {currentBlinds?.bb}</span>
								{/if}
							</button>
							<button class="level-arrow" aria-label="Next blind level" onclick={nextLevel} disabled={running || currentLevel >= levels.length - 1}>▶</button>
						</div>
						<div class="director-progress"><div
							class:progress-paused={!running}
							class:progress-break={running && currentBlinds?.break}
							class:progress-ending={running && displaySeconds <= 10}
							style={`width:${progress}%`}
						></div></div>
					</div>
				{/if}
				<section class="director-players">
					<div class="director-section-heading">
						<div><h1>Players</h1></div>
						<div class="director-player-count"><strong>{activePlayerCount}</strong><span>REMAINING</span></div>
					</div>
					{#if activePlayerCount === 0 && eliminatedPlayers.length > 0}
						<button class="home-primary-action" type="button" onclick={() => { weeklyWorkflowDismissed = false; showHistoricalLeagueEditor = false; }}>
							Open results submission <span>→</span>
						</button>
					{/if}

					{#if activePlayers.length === 0 && eliminatedPlayers.length === 0}
						<div class="director-empty">No players have been added to this tournament yet.</div>
					{:else}
						<div class="director-player-list">
							{#each [...activePlayers, ...eliminatedPlayersByPosition] as player (player.id)}
								<div
									class="director-player-swipe"
									class:dragging={swipedPlayerId === player.id}
									role="button"
									tabindex="0"
									aria-label={player.eliminated ? `Restore ${player.name}` : `Eliminate ${player.name}`}
									onkeydown={(event) => event.key === "Enter" && (player.eliminated ? restorePlayer(player.id) : removePlayer(player.id))}
									onpointerdown={(event) => startPlayerSwipe(event, player.id)}
									onpointermove={(event) => movePlayerSwipe(event, player.id)}
									onpointerup={() => endPlayerSwipe(player.id)}
									onpointercancel={cancelPlayerSwipe}
								>
									<div class="swipe-payment-reveal"><span>{player.paid ? 'MARK UNPAID' : 'PAID'}</span></div>
									<div class="swipe-trash-reveal"><icon name={player.eliminated ? "undo-2" : "user-round-x"} size="18"></icon><span>{player.eliminated ? 'RESTORE' : 'ELIMINATE'}</span></div>
									<div class="director-player-row" class:is-eliminated={player.eliminated} style:transform={`translateX(${swipedPlayerId === player.id ? playerSwipeOffset : 0}px)`}>
										<div class="director-player-identity">
											<strong>{player.name}</strong>
											{#if player.eliminated}
												<span>{player.eliminationPosition}{player.eliminationPosition === 1 ? 'ST' : player.eliminationPosition === 2 ? 'ND' : player.eliminationPosition === 3 ? 'RD' : 'TH'} PLACE</span>
											{/if}
											{#if !player.paid}
												<span class="payment-pill">UNPAID</span>
												{/if}
										</div>
									</div>
								</div>
							{/each}
						</div>
					{/if}
				</section>
			</section>
		{:else if activeTab === 'tables'}
			<Tables
				{activePlayerCount}
				{players}
				{eliminatedPlayers}
				{balanceMessage}
				{balanceSuggestions}
				{activePlayers}
				{tableCount}
				{tableNames}
				{venueName}
				renameTable={renameTable}
				{seatRole}
				{applyBalance}
				replacePlayer={replaceEliminatedSeat}
				{randomiseSeats}
			/>
		{:else if activeTab === 'blindlevels'}
			<section class="levels-card compact-levels">
					<div class="section-heading">
						<div>
							<span class="label">STRUCTURE</span>
							<h2>Blind Levels</h2>
						</div>

						<div class="section-actions">
							<button class="add" onclick={addLevel}> + Add level </button>

							<button class="sound mixed-toggle" onclick={() => { mixedGames = !mixedGames; schedulePlayerSave(); }}>
								{mixedGames ? 'Mixed games: ON' : 'Mixed games: OFF'}
							</button>
						</div>
					</div>

					<div class="table">
						<div class:single-game={!mixedGames} class="table-row table-head">
							<span>Level</span>

							{#if mixedGames}
								<span>Game</span>
							{/if}

							<span>SB</span>
							<span>BB</span>
							<span>Min</span>
							<span></span>
						</div>

						{#each levels as level, index}
							<div
								class:active={index === currentLevel}
								class:break-row={level.break}
								class:no-game-column={!mixedGames}
								class="table-row"
							>
								{#if level.break}
									<button class="level-button" onclick={() => selectLevel(index)}>
										{index + 1}
									</button>

									<strong>BREAK</strong>

									{#if mixedGames}
										<span></span>
										<span></span>
									{:else}
										<span></span>
									{/if}

									<input
										type="number"
										min="1"
										max="999"
										value={level.minutes}
										onchange={(e) => updateMinutes(index, e.currentTarget.value)}
									/>

									<button class="delete" onclick={() => removeLevel(index)}> × </button>
								{:else}
									<button class="level-button" onclick={() => selectLevel(index)}>
										{index + 1}
									</button>

									{#if mixedGames}
										<select
											class="game-select"
											value={level.game}
											onchange={(e) => {
												levels[index] = {
													...levels[index],
													game: e.currentTarget.value
												};
											}}
										>
											{#each games as game}
												<option value={game}>
													{game}
												</option>
											{/each}
										</select>
									{/if}

									<input
										type="number"
										min="100"
										step="100"
										value={level.sb}
										onchange={(e) => updateBlind(index, 'sb', e.currentTarget.value)}
									/>

									<input
										type="number"
										min="100"
										step="100"
										value={level.bb}
										onchange={(e) => updateBlind(index, 'bb', e.currentTarget.value)}
									/>

									<input
										type="number"
										min="1"
										max="999"
										value={level.minutes}
										onchange={(e) => updateMinutes(index, e.currentTarget.value)}
									/>

									<button class="delete" onclick={() => removeLevel(index)}> × </button>
								{/if}
							</div>

							{#if !level.break}
								<div class="level-actions">
									<button class="add-level-after" onclick={() => addLevelAfter(index)}>
										+ Level after Level {index + 1}
									</button>

									<button class="add-break" onclick={() => addBreak(index)}>
										+ Break after Level {index + 1}
									</button>
								</div>
							{/if}
						{/each}
					</div>
				</section>
		{:else if activeTab === 'setup'}
			<section class="players-workspace">

				<div class="players-roster">
					<div class="players-roster-heading">
						<h3>Player list</h3>
					</div>
					{#if players.length === 0}
						<p class="empty players-empty">No players added yet.</p>
					{:else}
						<div class="players-roster-list">
							<div class="players-roster-table-heading">
								<span>Player</span><span>Redtooth status</span><span></span>
							</div>
							{#each players as player (player.id)}
								<div class="players-roster-row">
									{#if player.redtoothId != null}
										<span class="players-name-label" title="Redtooth-linked player">{player.name}</span>
									{:else}
										<input class="players-name-input" aria-label="Player name" value={player.name} title="Edit player name" onchange={(e) => updatePlayerName(player.id, e.currentTarget.value)} />
									{/if}
									<span class="roster-status">
										{#if player.redtoothId != null}<span class="roster-tag tag-linked">Linked</span>{:else if !player.guest}<span class="roster-tag tag-unlinked">Not linked</span>{:else}<span class="roster-tag">Guest</span>{/if}
									</span>
									<button class="tiny delete-player-button" type="button" title="Delete player" onclick={() => deletePlayer(player.id)}>Delete</button>
								</div>
							{/each}
						</div>
					{/if}
				</div>

				<div class="players-add-panel">
					<form class="players-add-form" onsubmit={(e) => { e.preventDefault(); addPlayerFromForm(); }}>
						<label class="redtooth-player-input">
							<span>Player name</span>
							<div class="redtooth-autocomplete">
								<input value={newPlayerName} placeholder="Search Redtooth or enter a name" autocomplete="off" oninput={(e) => { newPlayerName = e.currentTarget.value; redtoothSelectedPlayer = null; searchRedtooth(e.currentTarget.value); }} />
								{#if redtoothSearchResults.length > 0}
									<div class="redtooth-search-results">
										{#each redtoothSearchResults as result}
											<button type="button" class="redtooth-search-result" onclick={() => selectRedtoothPlayer(result)}>
												<span><strong>{result.name}</strong><small>{result.games} games · {result.points} pts</small></span>
												<span class="redtooth-search-position">#{result.position}</span>
											</button>
										{/each}
									</div>
								{/if}
							</div>
						</label>
						<button class="primary add-player-submit" type="submit">+ Add player</button>
					</form>
				</div>
			</section>
		{:else if activeTab === 'payouts'}
			<section class="payout-card">
				<div class="section-heading">
					<div>
						<span class="label"> MONEY </span>

						<h2>Pot & Payouts</h2>
					</div>

					<div class="pot-total">
						£{prizePool.toLocaleString('en-GB')}
					</div>
				</div>

				<div class="payout-buyin-field">
					<label>
						Entry Cost (£)
						<input type="number" min="5" step="5" bind:value={buyInAmount} />
					</label>
				</div>

				<div class="money-grid">
					<div class="money-stat">
						<span>PLAYERS</span>
						<strong>
							{players.length}
						</strong>
					</div>

					{#if maxRebuys > 0 || maxTopUps > 0}
						<div class="money-stat">
							<span>ENTRIES</span>
							<strong>
								{totalEntries}
							</strong>
						</div>
					{/if}

				</div>

				<div class="payout-section">
					<div class="section-heading">
						<div>
							<span class="label"> PAYOUT STRUCTURE </span>

							<h3>Automatic payouts</h3>
						</div>

						<span class="total-percent">
							£{payoutTotal.toLocaleString('en-GB')}
							/ £{prizePool.toLocaleString('en-GB')}
						</span>
					</div>

					{#if payouts.length}
						{#each payouts as payout}
							<div class="payout-row">
								<strong>
									{payout.place}
									{payout.place === 1
										? 'st'
										: payout.place === 2
											? 'nd'
											: payout.place === 3
												? 'rd'
												: 'th'}
								</strong>

								<span></span>
								<span></span>

								<b>
									£{payout.amount.toLocaleString('en-GB')}
								</b>
							</div>
						{/each}
					{:else}
						<p class="empty">Add players to calculate payouts.</p>
					{/if}
				</div>
			</section>
		{/if}

		{#if balanceChoiceOptions.length}
			<div class="modal-backdrop" role="presentation">
				<div class="settings-modal" role="dialog" aria-modal="true" aria-labelledby="balance-choice-title">
					<div class="settings-heading">
						<div><span class="settings-eyebrow">TABLE BALANCING</span><h2 id="balance-choice-title">How many tables?</h2></div>
						<button class="modal-close" type="button" aria-label="Cancel table balancing" onclick={() => (balanceChoiceOptions = [])}>×</button>
					</div>
					<p>Both layouts keep every table between 5 and 8 players. Choose the arrangement you prefer.</p>
					{#each balanceChoiceOptions as option (option.tableCount)}
						<button class="balance-layout-option" type="button" onclick={() => chooseBalanceTableCount(option)}>
							<strong>{option.tableCount} tables</strong><span>{option.sizes} players per table</span><small>{option.moves.length ? option.moves.length + ' player moves' : 'Keep current seating'}</small>
						</button>
					{/each}
					<button class="balance-choice-cancel" type="button" onclick={() => (balanceChoiceOptions = [])}>Cancel</button>
				</div>
			</div>
		{/if}
		{#if balanceMessage && balanceSuggestions.length}
			<div class="table-balance-toast" role="status" aria-live="polite">
				<div class="table-balance-toast-copy">
					<strong>{balanceAction === 'merge' ? 'Merge tables' : balanceAction === 'split' ? 'Split table' : 'Balance tables'}</strong>
					<span>{balanceMessage}</span>
					<small>{balanceSuggestions.map((move) => move.name).join(', ')}</small>
				</div>
				<div class="table-balance-toast-actions">
					<button type="button" class="balance-toast-dismiss" onclick={() => { balanceMessage = ''; balanceSuggestions = []; }}>Dismiss</button>
					<button type="button" class="balance-toast-accept" onclick={applyBalance}>Apply</button>
				</div>
			</div>
		{/if}
	</main>
	{#if showSettings}
		<div
			class="modal-backdrop settings-backdrop"
			role="presentation"
			onclick={(e) => e.target === e.currentTarget && (showSettings = false)}
		>
			<div class="settings-modal" role="dialog" aria-modal="true" aria-labelledby="settings-title">
				<div class="settings-heading">
					<div>
						<span class="settings-eyebrow">PREFERENCES</span>
						<h2 id="settings-title">Tournament settings</h2>
					</div>
					<button class="modal-close" type="button" aria-label="Close settings" onclick={() => (showSettings = false)}>×</button>
				</div>

				<div class="settings-option">
					<div><strong>Venue</strong><span>{venueName}</span></div>
					<a class="settings-venue-link" href="/" onclick={(event) => { event.preventDefault(); void logout(); }}>Log out</a>
				</div>

				<div class="settings-option settings-number-option">
					<div><strong>Maximum rebuys</strong><span>Maximum rebuys allowed per player. Set to 0 to hide rebuys.</span></div>
					<input class="settings-number" type="number" min="0" step="1" aria-label="Maximum rebuys per player" bind:value={maxRebuys} />
				</div>
				<div class="settings-option settings-number-option">
					<div><strong>Maximum top-ups</strong><span>Maximum top-ups allowed per player. Set to 0 to hide top-ups.</span></div>
					<input class="settings-number" type="number" min="0" step="1" aria-label="Maximum top-ups per player" bind:value={maxTopUps} />
				</div>
				<div class="settings-option settings-number-option">
					<div><strong>Maximum tables</strong><span>Maximum number of physical tables this venue can use.</span></div>
					<input class="settings-number" type="number" min="1" max="30" step="1" aria-label="Maximum tables at this venue" bind:value={maxTables} onblur={() => { maxTables = Math.max(1, Math.min(30, Math.floor(Number(maxTables) || 1))); schedulePlayerSave(); }} />
				</div>

				<div class="settings-option">
					<div><strong>League results</strong><span>Edit placements for any recorded week in the current Redtooth season.</span></div>
					<button class="settings-venue-link" type="button" onclick={() => { showSettings = false; showHistoricalLeagueEditor = true; weeklyWorkflowDismissed = false; }}>Edit weeks</button>
				</div>

				<div class="settings-option">
					<div><strong>Alarm sound</strong><span>Play an alarm when a blind level ends</span></div>
					<button class:enabled={soundEnabled} class="settings-switch" type="button" role="switch" aria-label="Alarm sound" aria-checked={soundEnabled} onclick={() => (soundEnabled = !soundEnabled)}><span></span></button>
				</div>
				<div class="settings-option">
					<div><strong>Voice announcements</strong><span>Announce the next level when blinds change</span></div>
					<button class:enabled={announcementEnabled} class="settings-switch" type="button" role="switch" aria-label="Voice announcements" aria-checked={announcementEnabled} onclick={() => (announcementEnabled = !announcementEnabled)}><span></span></button>
				</div>
				<div class="settings-option">
					<div><strong>Keep screen awake</strong><span>Prevent your phone screen from sleeping during an active tournament</span></div>
					<button class:enabled={keepScreenAwake} class="settings-switch" type="button" role="switch" aria-label="Keep screen awake" aria-checked={keepScreenAwake} onclick={() => { keepScreenAwake = !keepScreenAwake; window.localStorage.setItem('poker-keep-screen-awake', String(keepScreenAwake)); void updateScreenWakeLock(); }}><span></span></button>
				</div>

				<div class="settings-danger">
					<div><strong>Reset tournament</strong><span>Clear players and results and return to level 1</span></div>
					<button class="settings-reset" type="button" onclick={() => { showSettings = false; resetTournament(); }}>Reset</button>
				</div>
			</div>
		</div>
	{/if}

	{#if showClock}
		<div
			class="modal-backdrop"
			role="presentation"
			onclick={(e) => e.target === e.currentTarget && closeClock()}
		>
			<div
				class:strobe={clockRunning && clockRemaining <= 10 && clockRemaining > 0}
				class="clock-modal"
				role="dialog"
				aria-modal="true"
				aria-label="Call the Clock"
				tabindex="-1"
			>
				<button class="modal-close" onclick={closeClock}> × </button>

				<span class="label"> CALL THE CLOCK </span>

				<div class="call-clock-number">
					{clockRemaining}
				</div>

				<p>
					{clockRemaining > 10
						? '30 second decision clock'
						: clockRemaining > 0
							? '10 seconds remaining'
							: 'TIME!'}
				</p>

				<div class="clock-controls">
					<button class="primary" onclick={clockRunning ? stopClock : startClock}>
						{clockRunning ? 'Pause' : clockRemaining === 0 ? 'Start again' : 'Start'}
					</button>

					<button class="secondary" onclick={resetClock}> Reset </button>
				</div>
			</div>
		</div>
	{/if}
	{/if}
</div>
{/if}

<style>
	.install-gate-loading { min-height:100dvh; display:grid; place-items:center; padding:24px; background:#171719; color:#AAA5A0; }
	.install-gate { min-height:100dvh; display:grid; place-items:center; padding:24px; background:radial-gradient(circle at top, rgba(255,255,255,.055), transparent 32rem),#171719; color:#F1EEE9; }
	.install-gate-card { width:min(520px,100%); padding:clamp(26px,6vw,44px); border:1px solid #444247; border-radius:18px; background:#222225; box-shadow:0 24px 70px #0005; }
	.install-gate-brand { display:flex; flex-wrap:wrap; align-items:baseline; column-gap:.32em; row-gap:2px; margin:0 0 24px; font-family:"League Spartan",ui-sans-serif,system-ui,sans-serif; font-size:clamp(1.8rem,5vw,2rem); font-weight:400; line-height:1; letter-spacing:-.01em; overflow-wrap:anywhere; }
	.install-gate-wordmark { color:#F1EEE9; font-weight:800; text-shadow:0 1px 0 rgba(255,235,195,.35),0 2px 3px rgba(0,0,0,.4); }
	.install-gate-venue { color:#AAA5A0; font-weight:400; text-shadow:none; }
	.install-gate-copy { color:#AAA5A0; line-height:1.6; }
	.install-gate-steps { display:grid; gap:12px; margin:24px 0; padding-left:22px; color:#c4cbd1; line-height:1.5; }
	.install-gate-primary { width:100%; min-height:48px; margin-top:18px; padding:12px 18px; border:0; border-radius:9px; background:#98483D; color:#F1EEE9; font-weight:800; cursor:pointer; }
	.install-gate-secondary { width:100%; min-height:44px; margin-top:10px; padding:10px 16px; border:1px solid #444247; border-radius:9px; background:transparent; color:#c4cbd1; font-weight:700; cursor:pointer; }
	.install-gate-skip-option { display:flex; align-items:center; justify-content:center; gap:9px; margin:16px 0 4px; color:#AAA5A0; font-size:12px; cursor:pointer; }
	.install-gate-skip-option input { width:16px; height:16px; margin:0; accent-color:#98483D; }
	.install-gate-status { color:#98483D; font-size:.9rem; line-height:1.5; }
	.install-gate-back { display:block; margin-top:24px; color:#706D70; font-size:.85rem; text-align:center; text-decoration:none; }
	:global(*) {
		box-sizing: border-box;
	}:global(body) {
		margin: 0;
		background: #171719;
		color: #F1EEE9;
		font-family: Inter, ui-sans-serif, system-ui, sans-serif;
	}.tournament-loading { position: fixed; inset: 0; z-index: 2000; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 13px; padding: 24px; background: #171719; color: #F1EEE9; text-align: center; }
.tournament-loading strong { font-size: 16px; font-weight: 700; }
.tournament-loading span { max-width: 320px; color: #706D70; font-size: 13px; line-height: 1.5; }
.tournament-loading button { margin-top: 8px; padding: 10px 20px; border: 1px solid #98483D; border-radius: 8px; background: #98483D; color: #F1EEE9; font-weight: 750; }
.loading-spinner { width: 34px; height: 34px; border: 3px solid #444247; border-top-color: #98483D; border-radius: 50%; animation: tournament-spin .8s linear infinite; }
@keyframes tournament-spin { to { transform: rotate(360deg); } }
:global(button), :global(input), :global(select) {
		font: inherit;
	}.app {
		height: 100dvh;
		min-height: 100dvh;
		padding: 0;
		display: flex;
		flex-direction: column;
		overflow: hidden;
		transition:
			background-color 0.45s ease,
			background 0.45s ease;
		background:
			#171719;
	}.header, main, .tabs {
		width: min(1400px, 100%);
		margin-left: auto;
		margin-right: auto;
	}.header {
		flex: 0 0 auto;
		display: flex;
		align-items: center;
		justify-content: space-between;
		margin-bottom: 14px;
	}main {
		flex: 1;
		min-height: 0;
		overflow: hidden;
	}.tabs {
		order: 10;
		flex: 0 0 auto;
		margin-top: 8px;
	}.header-actions {
		display: flex;
		gap: 7px;
		flex-wrap: wrap;
	}.label {
		color: #8f969d;
		font-size: 0.68rem;
		font-weight: 800;
		letter-spacing: 0.12em;
		margin: 0 0 5px;
	}h1, h2, h3 {
		margin: 0;
	}h1 {
		font-size: clamp(1.8rem, 4vw, 3rem);
		letter-spacing: -0.045em;
	}h2 {
		font-size: 1.35rem;
	}h3 {
		font-size: 1rem;
	}button {
		border: 0;
		cursor: pointer;
	}.sound, .add, .clock-button {
		border: 1px solid #444247;
		background: #222225;
		color: #e8eaec;
		padding: 8px 11px;
		border-radius: 9px;
	}.clock-button {
		background: #e7e9ea;
		color: #171719;
		font-weight: 800;
	}.tabs {
		display: flex;
		gap: 4px;
		border-top: 1px solid #303034;
		padding-top: 5px;
		margin-bottom: 0;
	}.tabs button {
		padding: 9px 14px;
		background: #222225;
		color: #7f878e;
		border-bottom: 2px solid transparent;
	}.tabs button.active {
		color: #F1EEE9;
		border-color: #F1EEE9;
	}.mode-play {
		background: #053029;
	}.mode-break {
		background: #641919;
	}.mode-paused {
		background: #173c62;
	}/* =========================
     TIMER TAB
     ========================= */

	.mixed-toggle {
		border: 1px solid #444247;
		background: #222225;
		color: #e8eaec;
		padding: 8px 11px;
		border-radius: 9px;
		font-weight: 700;
	}.mixed-toggle:hover {
		background: #303034;
	}.primary {
		min-width: 130px;
		background: #F1EEE9;
		color: #171719;
		font-size: 1rem;
		font-weight: 800;
	}.secondary {
		width: 46px;
		background: #303034;
		color: #F1EEE9;
		font-size: 1.3rem;
		border-radius: 9px;
	}/* =========================
     SETUP
     ========================= */

.levels-card, .payout-card {
		background: #17191b;
		border: 1px solid #292d30;
		border-radius: 14px;
		color: #F1EEE9;
		box-sizing: border-box;
	}.levels-card {
		padding: 15px;
	}.payout-buyin-field { max-width:220px; margin:0 0 16px; }.payout-buyin-field label { display:flex; flex-direction:column; gap:7px; color:#8e969d; font-size:12px; font-weight:700; }.payout-buyin-field input { width:100%; min-height:42px; padding:9px 12px; font-size:16px; }.payout-card {
		padding: 20px;
		min-height: 0;
		overflow: hidden;
	}/* Make the players card substantially wider */
/* On smaller screens, stack the two columns */
	@media (max-width: 1100px) {



	}
	@media (max-width: 700px) {
	}.compact-levels .section-heading {
		margin-bottom: 9px;
	}.table {
		width: 100%;
		overflow-x: hidden;
	}.table-row {
		display: grid;
		grid-template-columns: 45px minmax(0, 1.3fr) repeat(3, minmax(0, 1fr)) 30px;
		gap: 6px;
		align-items: center;
		width: 100%;
		padding: 5px;
		border-radius: 8px;
	}.table-row.no-game-column {
		grid-template-columns: 45px minmax(0, 1fr) minmax(0, 1fr) minmax(0, 1fr) 30px;
	}.table-row input, .table-row select {
		width: 100%;
		min-width: 0;
		padding: 7px;
		border: 1px solid #444247;
		border-radius: 6px;
		background: #171719;
		color: #F1EEE9;
	}

	@keyframes redtoothViewIn {
		from {
			opacity: 0;
			transform: translateY(5px);
		}

		to {
			opacity: 1;
			transform: translateY(0);
		}
	}

	@media (prefers-reduced-motion: reduce) {
	}.table-row select {
		cursor: pointer;
		appearance: auto;
	}.table-row select option {
		background: #171719;
		color: #F1EEE9;
	}.table-row.active {
		background: #303034;
	}.break-row {
		background: #5b1717 !important;
		color: #fff;
	}.table-head {
		color: #777f87;
		font-size: 0.62rem;
		font-weight: 800;
		letter-spacing: 0.07em;
		text-transform: uppercase;
	}.table-row input {
		width: 100%;
		min-width: 0;
		padding: 7px;
		border: 1px solid #444247;
		border-radius: 6px;
		background: #171719;
		color: #F1EEE9;
	}.level-button {
		background: #222225;
		color: #F1EEE9;
		text-align: left;
		padding: 7px;
		font-size: 0.75rem;
	}.delete {
		background: #222225;
		color: #777f87;
		font-size: 1.1rem;
	}.add-player-submit {
		height: 39px;
		min-width: 130px;
		background: #F1EEE9;
		color: #171719;
		font-size: 1rem;
		font-weight: 800;
		border-radius: 9px;
	}.tiny {
		padding: 5px 6px;
		border-radius: 5px;
		background: #303034;
		color: #dfe3e6;
		font-size: 0.6rem;
	}.empty {
		color: #858d95;
		font-size: 0.78rem;
		margin-top: 15px;
	}/* =========================
     PAYOUTS
     ========================= */

	.payout-card {
		max-width: 760px;
	}.pot-total {
		font-size: 2rem;
		font-weight: 800;
	}.money-grid {
		display: grid;
		grid-template-columns: repeat(4, 1fr);
		gap: 8px;
		margin-top: 15px;
	}.money-stat {
		padding: 13px;
		border: 1px solid #303034;
		border-radius: 9px;
		background: #171719;
	}.money-stat span {
		display: block;
		color: #8f969d;
		font-size: 0.62rem;
		font-weight: 800;
		letter-spacing: 0.08em;
	}.money-stat strong {
		display: block;
		margin-top: 3px;
		font-size: 1.15rem;
	}.payout-section {
		margin-top: 22px;
		border-top: 1px solid #303034;
		padding-top: 18px;
	}.total-percent {
		font-weight: 800;
	}.payout-row {
		display: grid;
		grid-template-columns: 55px 1fr 25px 120px;
		align-items: center;
		gap: 8px;
		padding: 9px 0;
		border-bottom: 1px solid #303034;
	}.payout-row b {
		text-align: right;
	}/* =========================
     CLOCK MODAL
     ========================= */

	.modal-backdrop {
		position: fixed;
		inset: 0;
		background: #171719;
		backdrop-filter: blur(5px);
		display: grid;
		place-items: center;
		z-index: 100;
	}.clock-modal {
		position: relative;
		width: min(430px, calc(100vw - 30px));
		padding: 34px;
		border: 1px solid #444b51;
		border-radius: 20px;
		background: #222225;
		text-align: center;
		box-shadow: 0 30px 100px rgba(0, 0, 0, 0.55);
	}.modal-close {
		position: absolute;
		right: 12px;
		top: 8px;
		background: #222225;
		color: #8f969d;
		font-size: 1.7rem;
	}.call-clock-number {
		font-size: clamp(7rem, 25vw, 11rem);
		font-weight: 900;
		line-height: 0.95;
		letter-spacing: -0.08em;
		margin: 20px 0 8px;
		font-variant-numeric: tabular-nums;
	}.clock-modal p {
		color: #8f969d;
		margin: 0 0 22px;
	}.clock-controls {
		display: flex;
		justify-content: center;
		gap: 8px;
	}.clock-controls .secondary {
		width: auto;
		padding: 0 18px;
		font-size: 0.9rem;
	}.strobe .call-clock-number {
		animation: clockPulse 0.55s steps(2, end) infinite;
	}

	@keyframes clockPulse {
		50% {
			opacity: 0.58;
			transform: scale(1.025);
		}
	}/* =========================
     RESPONSIVE
     ========================= */

	@media (max-width: 1050px) {

	}

	@media (max-width: 760px) {.app {
			padding: 14px;
		}.header {
			display: block;
		}.header-actions {
			margin-top: 10px;
		}.tabs {
			overflow-x: auto;
		}.money-grid {
			grid-template-columns: repeat(2, 1fr);
		}
	}

	@media (max-width: 500px) {h1 {
			font-size: 1.65rem;
		}.levels-card, .payout-card {
			padding: 13px;
		}.payout-row {
			grid-template-columns: 45px 80px 20px 1fr;
		}

	}.redtooth-player-input {
		margin-top: 10px;
		display: block;
	}.redtooth-autocomplete {
		position: relative;
	}.redtooth-search-results {
		position: absolute;
		z-index: 100;
		left: 0;
		right: 0;
		/* The add-player form sits below the roster, so open suggestions upward. */
		top: auto;
		bottom: calc(100% + 4px);
		max-height: min(40vh, 280px);
		overflow-y: auto;
		overscroll-behavior: contain;
		-webkit-overflow-scrolling: touch;
		background: #303034;
		border: 1px solid #3b4249;
		border-radius: 9px;
		box-shadow: 0 12px 30px rgba(0, 0, 0, 0.35);
		overflow-x: hidden;
	}.redtooth-search-result {
		width: 100%;
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		padding: 10px 12px;
		background: #303034;
		color: #F1EEE9;
		text-align: left;
		border-bottom: 1px solid #444247;
		cursor: pointer;
	}.redtooth-search-result:last-child {
		border-bottom: 0;
	}.redtooth-search-result:hover {
		background: #2b3137;
	}.redtooth-search-result strong {
		display: block;
		color: #F1EEE9;
		font-size: 13px;
	}.redtooth-search-result small {
		display: block;
		margin-top: 2px;
		color: #AAA5A0;
		font-size: 10px;
	}.redtooth-search-position {
		flex-shrink: 0;
		color: #7ed39b;
		font-size: 12px;
		font-weight: 800;
	}.cast-status { color: #9aa1a8; font-size: 0.72rem; margin-top: 8px; }.level-actions {
		display: flex;
		justify-content: center;
		align-items: center;
		gap: 8px;
		margin: 4px 0;
	}.add-level-after, .add-break {
		border: 0;
		background: #222225;
		font-size: 0.65rem;
		font-weight: 700;
		cursor: pointer;
		padding: 4px 8px;
	}.add-level-after {
		color: #8a9197;
	}.add-level-after:hover {
		color: #d0d4d7;
	}.add-break {
		color: #a85b60;
	}.add-break:hover {
		color: #d37a80;
	}/* Tournament Director: black and gold control surface */
	.app, .mode-play, .mode-break, .mode-paused {
		background: #171719 !important;
		color: #F1EEE9;
	}.header { border-bottom: 1px solid rgba(196,163,106,.2); padding-bottom: 12px; }.sound, .add, .clock-button, .tabs button, .secondary, .mixed-toggle {
		background: #171717; color: #B65345; border: 1px solid #5a482b; border-radius: 8px;
	}.clock-button, .tabs button.active { background: #98483D; color: #F1EEE9; border-color: #98483D; }.tabs { border-color: rgba(196,163,106,.25); }.tabs button.active { border-bottom-color: #98483D; }.levels-card, .payout-card, .director-players {
		background: #141414; border: 1px solid #403522; border-radius: 14px; color: #F1EEE9;
	}.primary { background: #98483D; color: #F1EEE9; border-radius: 8px; }input, select { background: #171719; color: #F1EEE9; border: 1px solid #51432c; border-radius: 7px; }.director-dashboard { height:100%; min-height:0; overflow:auto; padding: 0 0 22px; }.director-level-bar { display:grid; grid-template-columns:56px minmax(0,1fr) 56px; gap:10px; align-items:stretch; max-width:900px; margin:0 auto; }.level-arrow { border:1px solid #6b5732; border-radius:12px; background:#171512; color:#98483D; font-size:22px; font-weight:900; min-height:150px; touch-action:manipulation; }.level-arrow:disabled { opacity:.25; }.level-main { display:flex; flex-direction:column; align-items:center; justify-content:center; gap:5px; min-height:150px; padding:14px; border:1px solid #80683b; border-radius:12px; background:#222225; color:#F1EEE9; touch-action:manipulation; }.director-eyebrow { color:#98483D; font-size:10px; font-weight:900; letter-spacing:.18em; }.level-main strong { color:#f3e5c5; font-size:clamp(20px,3vw,30px); letter-spacing:.08em; }.director-blinds { color:#98483D; font-size:clamp(21px,4vw,34px); font-weight:900; font-variant-numeric:tabular-nums; }.director-clock { color:#fff; font-size:clamp(34px,7vw,58px); line-height:1; font-weight:900; font-variant-numeric:tabular-nums; }.director-hint { color:#95876e; font-size:9px; letter-spacing:.16em; font-weight:800; }.director-progress { height:4px; max-width:850px; margin:9px auto 0; background:#29251e; border-radius:9px; overflow:hidden; }.director-progress div { height:100%; background:#98483D; transition:width .25s linear; }.director-progress div.progress-paused { background:#b94a4a; }.director-progress div.progress-break { background:#315f91; }.director-progress div.progress-ending { animation: progress-ending-glow 1s ease-in-out infinite; }
	@keyframes progress-ending-glow {
		0%, 100% { filter:brightness(1); box-shadow:0 0 2px rgba(196,163,106,.35); }
		50% { filter:brightness(1.55); box-shadow:0 0 12px 3px rgba(196,163,106,.9); }
	}
	@media (prefers-reduced-motion: reduce) {.director-progress div.progress-ending { animation:none; filter:brightness(1.35); box-shadow:0 0 8px 2px rgba(196,163,106,.65); }
	}.director-level-context { display:flex; justify-content:space-between; gap:12px; max-width:850px; margin:8px auto 18px; color:#8f8779; font-size:10px; font-weight:800; letter-spacing:.08em; }.director-players { max-width:900px; margin:0 auto; padding:16px; }.director-section-heading { display:flex; justify-content:space-between; align-items:center; margin-bottom:12px; }.director-section-heading h1 { color:#F1EEE9; font-size:24px; margin-top:3px; }.director-player-count { display:flex; align-items:center; gap:7px; color:#98483D; font-size:10px; font-weight:800; letter-spacing:.12em; }.director-player-count strong { font-size:26px; }.director-player-list { display:flex; flex-direction:column; gap:6px; }.director-player-swipe { position:relative; overflow:hidden; isolation:isolate; border-radius:9px; touch-action:pan-y; user-select:none; }.director-player-swipe .director-player-row { position:relative; z-index:2; opacity:1 !important; background:#171719 !important; transition:transform .2s ease; }.director-player-swipe.dragging .director-player-row { transition:none; }.swipe-trash-reveal { position:absolute; inset:2px 2px 2px auto; width:112px; display:flex; align-items:center; justify-content:center; gap:7px; border-radius:0 !important; background:#b83c3c; color:#fff; } .swipe-trash-reveal span { color:#111; font-size:10px; font-weight:900; letter-spacing:.035em; white-space:nowrap; }.swipe-payment-reveal { position:absolute; inset:2px auto 2px 2px; width:112px; display:flex; align-items:center; justify-content:center; border-radius:0 !important; background:#397b58; color:#fff; font-size:10px; font-weight:900; letter-spacing:.06em; }.payment-pill { display:inline-flex; align-items:center; width:max-content; padding:4px 9px; border:1px solid #ef5350; border-radius:999px; background:#c62828; color:#fff !important; font-size:10px !important; font-weight:900; letter-spacing:.08em; box-shadow:0 0 0 1px #c62828; }.director-player-row { display:flex; align-items:center; justify-content:space-between; gap:12px; min-height:58px; padding:9px 10px; border:1px solid #30291e; border-radius:9px; background:#191817; }.director-player-identity { display:flex; flex-direction:column; min-width:0; gap:4px; }.director-player-identity strong { overflow-wrap:anywhere; color:#f2eee5; font-size:14px; }.director-player-identity span { color:#8f8779; font-size:9px; font-weight:800; letter-spacing:.08em; }.is-eliminated { opacity:1 !important; background:#171719 !important; }.is-eliminated .director-player-identity strong { text-decoration:line-through; color:#a49b8d; }.director-empty { padding:26px 12px; text-align:center; color:#8f8779; }
	@media (max-width:700px) {.app { height:100dvh; min-height:100dvh; padding:10px 10px max(8px, env(safe-area-inset-bottom)); }.header { align-items:flex-start; gap:8px; margin-bottom:8px; }.header-actions { justify-content:flex-end; gap:5px; }.header-actions .sound { display:none; }.clock-button { padding:7px 9px; font-size:11px; }.tabs { gap:2px; overflow-x:auto; white-space:nowrap; margin-top:6px; }.tabs button { flex:1 0 auto; padding:9px 10px; font-size:12px; }main { overflow:hidden; }.director-dashboard { padding-bottom:12px; }.director-level-bar { grid-template-columns:42px minmax(0,1fr) 42px; gap:6px; }.level-arrow { min-height:136px; font-size:17px; }.level-main { min-height:136px; padding:9px 5px; }.director-clock { font-size:clamp(38px,12vw,54px); }.director-level-context { font-size:9px; margin-bottom:12px; }.director-players { padding:11px; }.director-player-row { min-height:60px; padding:8px; gap:7px; }.director-player-identity strong { font-size:13px; }
	}/* Match the original Chromecast receiver colourway throughout the TDC */
	.app, .mode-play, .mode-break, .mode-paused {
		background: #171719 !important;
		color: #F1EEE9 !important;
	}.levels-card, .payout-card, .clock-modal {
		background: #222225 !important;
		border-color: #444247 !important;
		color: #F1EEE9 !important;
	}.director-players {
		background: #222225 !important;
		border-color: transparent !important;
		color: #F1EEE9 !important;
	}.director-eyebrow, .director-blinds, .director-player-count {
		color: #98483D !important;
	}.header { border-bottom-color: rgba(196,163,106,.2) !important; }.tabs { border-color: rgba(196,163,106,.25) !important; }.tabs button, .sound, .add, .secondary, .mixed-toggle, .level-arrow {
		background: #222225 !important;
		color: #B65345 !important;
		border-color: #444247 !important;
	}.clock-button, .tabs button.active, .primary {
		background: #98483D !important;
		color: #171719 !important;
		border-color: #98483D !important;
	}.level-main {
		background: #222225 !important;
		border-color: #5b4b32 !important;
	}.director-player-row {
		background: #222225 !important;
		border-color: #444247 !important;
	}.director-player-identity strong, .director-section-heading h1 { color: #F1EEE9 !important; }.director-player-identity span, .director-hint, .director-level-context, .director-empty { color: #8e969d !important; }.director-progress { background: #303034 !important; }input, select {
		background: #171719 !important;
		color: #F1EEE9 !important;
		border-color: #444247 !important;
	}/* Refined receiver-led palette: gold is an accent, never a dominant surface */
	.sound, .add, .clock-button, .tabs button, .secondary, .mixed-toggle, .primary, .level-arrow {
		background: #222225 !important;
		color: #d5d9dc !important;
		border: 1px solid #444247 !important;
		box-shadow: none !important;
	}.clock-button:hover, .sound:hover, .add:hover, .secondary:hover, .tabs button:hover, .primary:hover, .level-arrow:hover:not(:disabled) {
		background: #24282d !important;
		color: #F1EEE9 !important;
		border-color: #4a5158 !important;
	}.tabs button.active {
		background: #24282d !important;
		color: #98483D !important;
		border-color: #444247 !important;
		box-shadow: inset 0 -2px 0 #98483D !important;
	}.level-main {
		background: #222225 !important;
		border-color: #444247 !important;
		box-shadow: none !important;
	}.director-eyebrow, .director-blinds {
		color: #F1EEE9 !important;
	}.director-hint, .director-level-context, .director-player-count {
		color: #8e969d !important;
	}.director-player-count strong {
		color: #F1EEE9 !important;
	}.director-progress div {
		background: #98483D !important;
	}/* Responsive header: keep every tournament action available at every width */
	.header {
		flex-wrap: wrap !important;
		align-items: center !important;
		column-gap: 20px !important;
		row-gap: 12px !important;
	}.header > div:first-child {
		flex: 0 0 auto;
	}.header-actions {
		flex: 1 1 560px;
		min-width: 0;
		display: grid !important;
		grid-template-columns: repeat(5, minmax(0, 1fr));
		align-items: center;
		gap: 6px !important;
	}.header-actions > button {
		min-width: 0;
		min-height: 38px;
		padding: 8px 10px;
		white-space: nowrap;
		font-size: 12px;
	}.header-actions .sound {
		display: inline-flex !important;
		align-items: center;
		justify-content: center;
	}.header-actions .cast-status {
		grid-column: 1 / -1;
	}/* At tablet widths, let the toolbar occupy its own row rather than clipping. */
	@media (max-width: 1050px) {
		.header > div:first-child { flex-basis: 100%; }
		.header-actions {
			flex-basis: 100%;
			grid-template-columns: repeat(3, minmax(0, 1fr));
		}
	}
	@media (max-width: 700px) {.header {
			align-items: stretch !important;
			margin-bottom: 8px !important;
		}.header > div:first-child { flex-basis: 100%; }.header-actions {
			width: 100%;
			flex-basis: 100%;
			grid-template-columns: repeat(2, minmax(0, 1fr));
			gap: 6px !important;
		}.header-actions > button {
			min-height: 40px;
			padding: 8px 6px;
			font-size: 11px;
		}
	}/* Cleaner timer controls: use spacing and contrast, not outlined boxes. */
	.level-arrow {
		border: 0 !important;
		border-radius: 8px !important;
		background: #222225 !important;
		color: #AAA5A0 !important;
		font-size: 30px !important;
		box-shadow: none !important;
		transition: color .15s ease, background .15s ease !important;
	}.level-arrow:hover:not(:disabled) {
		background: #252a30 !important;
		color: #F1EEE9 !important;
	}.level-arrow:disabled {
		background: #222225 !important;
		color: #51585e !important;
		opacity: 1 !important;
	}.level-main {
		border: 0 !important;
		border-radius: 14px !important;
		background: #222225 !important;
		box-shadow: none !important;
	}.director-level-bar { gap: 4px !important; }.director-progress { height: 3px !important; }/* Replace individual player boxes with quiet separators. */
	.director-players {
		border: 0 !important;
		background: #171719 !important;
		box-shadow: none !important;
	}.director-player-row {
		border: 0 !important;
		border-bottom: 1px solid rgba(255,255,255,.07) !important;
		border-radius: 0 !important;
		background: #171719 !important;
	}.director-player-row:last-child { border-bottom: 0 !important; }/* Header settings control and compact preferences modal */
	.header-actions {
		flex: 1 1 auto !important;
		min-width: 0;
		display: flex !important;
		align-items: center;
		justify-content: flex-end;
		flex-wrap: wrap;
		gap: 8px !important;
	}.header-actions > button { flex: 0 0 auto; }.settings-backdrop { z-index: 110; padding: 16px; }.settings-modal {
		width: min(440px, 100%);
		padding: 22px;
		border: 1px solid #444247;
		border-radius: 16px;
		background: #222225;
		color: #F1EEE9;
		box-shadow: 0 22px 70px rgba(0,0,0,.5);
	}.settings-heading { display:flex; justify-content:space-between; align-items:flex-start; gap:16px; margin-bottom:18px; }.settings-heading h2 { margin:4px 0 0; color:#F1EEE9; font-size:20px; }.settings-eyebrow { color:#8e969d; font-size:9px; font-weight:800; letter-spacing:.16em; }.settings-option, .settings-danger { display:flex; align-items:center; justify-content:space-between; gap:16px; padding:16px 0; border-top:1px solid rgba(255,255,255,.08); }.settings-number-option > div { min-width:0; }.settings-number { flex:0 0 76px; width:76px; min-height:40px; padding:7px 9px; text-align:center; font-size:16px; font-weight:800; }.settings-option strong, .settings-danger strong { display:block; font-size:14px; font-weight:650; }.settings-option span:not(.settings-switch span), .settings-danger span { display:block; margin-top:4px; color:#8e969d; font-size:11px; line-height:1.4; }.settings-switch { flex:0 0 auto; width:44px; height:26px; padding:3px; border:0; border-radius:20px; background:#444247; cursor:pointer; transition:background .15s ease; }.settings-switch > span { display:block; width:20px; height:20px; border-radius:50%; background:#F1EEE9; transition:transform .15s ease; }.settings-switch.enabled { background:#98483D; }.settings-switch.enabled > span { transform:translateX(18px); }.settings-venue-link { color:#d5d9dc; background:#303034; border-radius:7px; padding:9px 12px; text-decoration:none; font-size:12px; font-weight:800; white-space:nowrap; }.settings-danger { margin-top:4px; }.settings-reset { flex:0 0 auto; padding:9px 13px; border:0; border-radius:7px; background:#452626; color:#e1a09b; font-size:12px; font-weight:750; cursor:pointer; }.settings-reset:hover { background:#603030; }
	@media (max-width:700px) {.header-actions { flex:1 1 100% !important; display:flex !important; flex-wrap:nowrap; justify-content:flex-start; }.header-actions > button { min-height:40px; }.settings-modal { padding:18px; }
	}/* Timer hierarchy: prominent countdown, quieter blind information */
	.level-main { gap: 7px !important; }.director-clock {
		order: 2;
		font-size: clamp(58px, 9vw, 88px) !important;
		line-height: .98 !important;
		letter-spacing: -.045em;
	}.level-main strong { order: 3; font-size: 13px !important; letter-spacing: .12em !important; color: #AAA5A0 !important; }.director-blinds { order: 4; font-size: clamp(17px, 2.4vw, 23px) !important; font-weight: 650 !important; color: #AAA5A0 !important; }.director-hint { order: 5; }.director-eyebrow { order: 1; }
	@media (max-width:700px) {.director-clock { font-size: clamp(56px, 16vw, 76px) !important; }.director-blinds { font-size: 17px !important; }
	}/* Timer refinements: larger settings control, email-style player rows and text tabs. */
.director-player-list {
		display: flex !important;
		flex-direction: column !important;
		gap: 0 !important;
		overflow: hidden;
		border-top: 1px solid #444247;
		border-bottom: 1px solid #444247;
		background: #171719 !important;
	}.director-player-swipe {
		border-bottom: 1px solid #444247;
		background: #222225;
	}.director-player-swipe:last-child {
		border-bottom: 0;
	}.director-player-row {
		min-height: 62px !important;
		padding: 12px 14px !important;
		border: 0 !important;
		border-radius: 0 !important;
		background: #222225 !important;
	}.director-player-identity strong {
		font-size: 17px !important;
		line-height: 1.3;
		font-weight: 650 !important;
	}.tabs {
		display: flex !important;
		gap: 22px !important;
		padding: 0 2px 1px !important;
		border: 0 !important;
		border-bottom: 1px solid #30353a !important;
		overflow-x: auto;
	}.tabs button {
		flex: 0 0 auto !important;
		padding: 11px 2px 10px !important;
		border: 0 !important;
		border-bottom: 2px solid transparent !important;
		border-radius: 0 !important;
		background: #222225 !important;
		color: #706D70 !important;
		font-size: 13px !important;
		font-weight: 600 !important;
		box-shadow: none !important;
	}.tabs button:hover {
		background: #222225 !important;
		color: #f0f1ef !important;
	}.tabs button.active {
		background: #222225 !important;
		color: #F1EEE9 !important;
		border: 0 !important;
		border-bottom: 2px solid #98483D !important;
		box-shadow: none !important;
	}

	@media (max-width: 700px) {.director-player-row {
			min-height: 58px !important;
			padding: 11px 12px !important;
		}.director-player-identity strong {
			font-size: 16px !important;
		}.tabs {
			gap: 18px !important;
		}
	}/* Keep the settings control aligned with the other header actions. */


	@media (max-width: 700px) {
	}/* Timer state colours: placed after the shared progress-bar override. */
	.director-progress div.progress-paused {
		background: #d94b50 !important;
	}.director-progress div.progress-break {
		background: #397fbd !important;
	}.director-progress div.progress-ending {
		animation: progress-ending-glow 1s ease-in-out infinite;
	}/* Setup page responsive layout and independent player-list scrolling */


	@media (max-width: 1100px) {
	}

	@media (max-width: 700px) {
	}


/* Compact Lucide-style icon toolbar and section navigation. */
.icon-action {
	width: 40px !important;
	min-width: 40px !important;
	height: 40px !important;
	min-height: 40px !important;
	padding: 0 !important;
	display: inline-flex !important;
	align-items: center !important;
	justify-content: center !important;
	border-radius: 9px !important;
}
.icon-action svg, .icon-tabs svg {
	width: 20px;
	height: 20px;
	fill: none;
	stroke: currentColor;
	stroke-width: 1.8;
	stroke-linecap: round;
	stroke-linejoin: round;
	flex: 0 0 auto;
}
.icon-tabs {
	gap: 14px !important;
}
.icon-tabs button {
	width: 42px;
	min-width: 42px;
	height: 42px;
	padding: 0 !important;
	display: inline-flex;
	align-items: center;
	justify-content: center;
}
.icon-tabs svg { width: 21px; height: 21px; }
@media (max-width: 700px) {
	.header-actions { flex: 0 0 auto !important; width: auto !important; }
	.header-actions > button { flex: 0 0 40px !important; }
	.icon-tabs { justify-content: space-around; gap: 8px !important; }
	.icon-tabs button { flex: 1 1 0 !important; max-width: 56px; }
}

	/* Players tab: rebuilt roster layout */
	.players-workspace { display:flex; flex-direction:column; gap:18px; width:100%; max-width:1200px; min-height:0; margin:0 auto; }
	.players-add-panel { position:relative; z-index:5; display:flex; align-items:flex-end; gap:12px; padding:16px 18px; background:#17191b; border:1px solid #292d30; border-radius:14px; }
	.players-add-form { display:flex; align-items:flex-end; flex:1; gap:10px; min-width:0; }
	.players-add-form .redtooth-player-input { flex:1; min-width:0; margin:0; }
	.players-add-form .redtooth-player-input > span { display:block; margin-bottom:6px; color:#9ba2a8; font-size:.68rem; font-weight:800; text-transform:uppercase; }
	.players-add-form .redtooth-autocomplete { width:100%; }
	.players-add-form input { box-sizing:border-box; width:100%; min-height:42px; margin:0; padding:10px 12px; border:1px solid #444247; border-radius:8px; background:#171719; color:#F1EEE9; }
	.players-add-form .add-player-submit { min-height:42px; height:42px; padding:0 16px; white-space:nowrap; }
	.players-roster { display:flex; flex-direction:column; flex:1 1 auto; min-height:240px; height:calc(100dvh - 350px); max-height:calc(100dvh - 350px); box-sizing:border-box; padding:16px 18px; overflow:hidden; background:#17191b; border:1px solid #292d30; border-radius:14px; }
	.players-roster-heading { display:flex; justify-content:space-between; align-items:center; gap:12px; padding-bottom:12px; border-bottom:1px solid #30353a; }
	.players-roster-heading h3 { margin:0; color:#F1EEE9; font-size:1rem; }
	.players-roster-list { flex:1 1 auto; min-height:0; overflow-y:auto; overscroll-behavior:contain; -webkit-overflow-scrolling:touch; padding-bottom:calc(76px + env(safe-area-inset-bottom)); scroll-padding-bottom:calc(76px + env(safe-area-inset-bottom)); }
	.players-roster-table-heading, .players-roster-row { display:grid; grid-template-columns:minmax(180px, 1fr) minmax(130px, 220px) 88px; align-items:center; column-gap:16px; padding:10px 8px; }
	.players-roster-table-heading { position:sticky; top:0; z-index:1; background:#17191b; border-bottom:1px solid #3a4046; color:#858d95; font-size:.67rem; font-weight:800; text-transform:uppercase; letter-spacing:.06em; }
	.players-roster-row { border-bottom:1px solid #303034; }
	
	.players-name-input { box-sizing:border-box; width:min(100%,360px); min-height:34px; padding:6px 9px; border:1px solid transparent; border-radius:0; background:#222225; color:#F1EEE9; font:inherit; font-size:.9rem; }
	.players-name-input:not(:disabled):hover { border-bottom-color:#444247; }
	.players-name-input:not(:disabled):focus { border:1px solid #59636d; border-radius:6px; outline:none; background:#171719; }
	.players-name-input:disabled { opacity:1; cursor:default; }
	
	.roster-tag { display:inline-flex; align-items:center; padding:3px 7px; border-radius:5px; background:#252a2f; color:#AAA5A0; font-size:.62rem; font-weight:750; white-space:nowrap; }
	.tag-linked { background:#1d3c2b; color:#8bd5a4; }.tag-unlinked { background:#422525; color:#e5a0a0; }
	.roster-status { display:flex; align-items:center; }
	.delete-player-button { justify-self:end; min-height:30px; padding:6px 10px; font-size:.68rem; background:#3b2525; color:#e9aaaa; }
	
	.players-empty { padding:20px 0; }
	@media (max-width:760px) {
		.players-add-panel { align-items:stretch; flex-direction:column; padding:14px; }
		.players-add-form { align-items:stretch; flex-direction:column; }
		.players-add-form .add-player-submit { width:100%; }
		.players-roster { flex:0 0 auto; height:50vh; max-height:50vh; min-height:260px; padding:13px; }
		.players-roster-heading { align-items:flex-start; flex-direction:column; }
		.players-roster-table-heading, .players-roster-row { grid-template-columns:minmax(0, 1fr) minmax(100px, 130px) 68px; column-gap:8px; padding:9px 3px; }
		.players-roster-table-heading { font-size:.58rem; }
		.players-name-input { width:100%; min-width:0; }
		.delete-player-button { padding:5px 7px; }
	}

	.players-name-label { display:flex; align-items:center; width:min(100%,360px); min-height:34px; padding:6px 9px; color:#F1EEE9; font-size:.9rem; overflow-wrap:anywhere; }

	/* Keep the unpaid indicator inline and aligned to the right of the name. */
	.director-player-identity {
		display:flex !important;
		flex-direction:row !important;
		align-items:center !important;
		justify-content:space-between !important;
		width:100%;
		gap:12px !important;
	}
	.payment-pill {
		flex:0 0 auto;
		margin-left:auto;
		border-color:#ef5350 !important;
		background:#c62828 !important;
		color:#fff !important;
	}

	/* Refined unpaid status and flat player-list separators. */
	.payment-pill {
		padding: 3px 8px !important;
		border: 1px solid #704044 !important;
		border-radius: 999px !important;
		background: #392326 !important;
		color: #e6a2a5 !important;
		font-size: 9px !important;
		font-weight: 750 !important;
		letter-spacing: .06em !important;
		box-shadow: none !important;
	}
	.director-player-list {
		border-top: 0 !important;
		border-bottom: 0 !important;
		border-radius: 0 !important;
		overflow: visible !important;
	}
	.director-player-swipe {
		overflow: hidden !important;
		border: none !important;
		border-bottom: 1px solid rgba(255, 255, 255, 0.08) !important;
		outline: none !important;
		box-shadow: none !important;
		border-image: none !important;
		border-radius: 0 !important;
		background: #222225 !important;
		background-image: none !important;
	}
	.director-player-swipe:last-child {
		border-bottom: 0 !important;
	}
	.director-player-row {
		border: none !important;
		outline: none !important;
		box-shadow: none !important;
		border-image: none !important;
		border-radius: 0 !important;
		background: #222225 !important;
		background-image: none !important;
	}

	/* Bottom icon navigation should sit directly on the app surface. */
	.icon-tabs, .icon-tabs button, .icon-tabs button:hover, .icon-tabs button:focus, .icon-tabs button:active {
		background: transparent !important;
		box-shadow: none !important;
	}
	.icon-tabs button.active {
		background: transparent !important;
		color: #98483D !important;
		box-shadow: none !important;
	}

	/* Player rows: remove the coloured outline/frame on every swipe row. */
	.director-player-list .director-player-swipe {
		border: 0 !important;
		border-bottom: 1px solid rgba(255, 255, 255, 0.18) !important;
		border-radius: 0 !important;
		outline: 0 !important;
		box-shadow: none !important;
		background-image: none !important;
	}
	.director-player-list .director-player-swipe:last-child {
		border-bottom: 0 !important;
	}
	.director-player-list .director-player-row, .director-player-list .director-player-row.is-eliminated {
		border: 0 !important;
		outline: 0 !important;
		box-shadow: none !important;
		background-image: none !important;
	}
	.director-player-list .director-player-swipe::before, .director-player-list .director-player-swipe::after, .director-player-list .director-player-row::before, .director-player-list .director-player-row::after {
		content: none !important;
		display: none !important;
	}
	/* Let the timer dashboard escape the app's padded, max-width content column. */
	.director-dashboard {
		width: 100vw !important;
		max-width: none !important;
		margin-left: calc(50% - 50vw) !important;
		margin-right: calc(50% - 50vw) !important;
	}
	/* Full-width, square-edged player list and swipe action panels. */
	.director-players {
		width: 100% !important;
		max-width: none !important;
		margin: 0 !important;
		padding-left: 0 !important;
		padding-right: 0 !important;
		box-sizing: border-box !important;
	}
	.director-player-list, .director-player-swipe {
		width: 100% !important;
		border-radius: 0 !important;
	}
	.swipe-trash-reveal, .swipe-payment-reveal {
		border-radius: 0 !important;
	}
	/* Timer page: remove the enclosing card/frame around the player list. */
	.director-dashboard > .director-players, .director-players {
		border: none !important;
		outline: none !important;
		box-shadow: none !important;
		background: transparent !important;
	}
	.director-players::before, .director-players::after {
		content: none !important;
		display: none !important;
	}


/* Keep dashboard headings and blind context inside narrow mobile screens. */
.director-section-heading {
	width: 100%;
	min-width: 0;
	gap: 8px;
	box-sizing: border-box;
}
.director-section-heading > div:first-child {
	min-width: 0;
	flex: 1 1 auto;
}
.director-section-heading h1 {
	font-size: clamp(18px, 5vw, 24px) !important;
	line-height: 1.15;
	margin: 0 !important;
	white-space: nowrap;
}
.director-player-count {
	flex: 0 0 auto;
	min-width: 0;
	gap: 5px;
	letter-spacing: .06em;
	white-space: nowrap;
}
.director-player-count strong {
	font-size: clamp(20px, 6vw, 26px) !important;
}
.director-player-count span {
	font-size: clamp(8px, 2.3vw, 10px);
}
.director-level-context {
	width: 100%;
	max-width: 100%;
	min-width: 0;
	display: grid !important;
	grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
	column-gap: 8px !important;
	box-sizing: border-box;
}
.director-level-context span {
	min-width: 0;
	font-size: clamp(8px, 2.5vw, 10px);
	letter-spacing: .035em;
	white-space: normal;
	overflow-wrap: anywhere;
}
.director-level-context span:last-child {
	text-align: right;
}



/* Preserve a safe gutter after the dashboard expands to viewport width. */
.director-dashboard {
	box-sizing: border-box !important;
	padding-left: 14px !important;
	padding-right: 14px !important;
}
.director-level-bar, .director-progress, .director-level-context, .director-players {
	min-width: 0;
	box-sizing: border-box;
}
.director-level-context {
	padding-left: 2px;
	padding-right: 2px;
}
.director-section-heading {
	padding-left: 2px;
	padding-right: 2px;
	box-sizing: border-box;
}
@media (max-width: 700px) {
	.director-dashboard {
		padding-left: 12px !important;
		padding-right: 12px !important;
	}
	.director-level-context span {
		font-size: 8px !important;
		letter-spacing: 0 !important;
	}
	.director-player-count {
		gap: 4px !important;
		letter-spacing: .025em !important;
	}
}

	/* Slightly lift the player-list surface from the page background. */
	.director-player-list {
		background: #171719 !important;
	}


/* The full timer stays in normal flow. The compact copy is a separate overlay,
   so changing its size cannot alter the scroll geometry of the player list. */
.director-sticky-timer {
	position: relative;
	z-index: 1;
	background: #171719;
	padding: 0 0 8px;
}
.director-compact-overlay {
	position: fixed;
	top: 0;
	left: 0;
	right: 0;
	z-index: 100;
	padding: 8px 14px;
	background: #171719;
	box-shadow: 0 5px 16px rgba(0,0,0,.35);
}
.director-compact-overlay .director-level-bar {
	grid-template-columns: 38px minmax(0, 1fr) 38px;
	gap: 6px;
}
.director-compact-overlay .level-arrow, .director-compact-overlay .level-main {
	min-height: 62px;
	height: 62px;
	padding: 5px 8px;
	border-radius: 9px;
}
.director-compact-overlay .level-main {
	gap: 2px;
	flex-direction: row;
	flex-wrap: wrap;
	column-gap: 10px;
}
.director-compact-overlay .director-clock {
	font-size: 27px !important;
	line-height: 1;
}
.director-compact-overlay .director-blinds {
	font-size: 16px !important;
}
.director-compact-overlay .level-main strong {
	font-size: 14px !important;
}
.director-compact-overlay .director-progress {
	margin-top: 5px;
}
@media (max-width: 700px) {
	.director-compact-overlay { padding: 8px 12px; }
}


.install-app-button {
	flex: 0 1 auto;
	width: auto;
	min-width: 0;
	max-width: 100%;
	min-height: 36px;
	padding: 0 clamp(7px, 1.2vw, 11px);
	border: 1px solid #53645c;
	border-radius: 8px;
	background: #1b2922;
	color: #F1EEE9;
	font: inherit;
	font-size: clamp(10px, 0.9vw, 12px);
	font-weight: 700;
	line-height: 1.1;
	white-space: nowrap;
	cursor: pointer;
}
@media (max-width: 700px) {
	.header-actions > .install-app-button {
		flex: 0 0 auto !important;
		width: max-content !important;
		min-width: max-content !important;
		max-width: none !important;
		min-height: 40px !important;
		padding: 7px 12px !important;
		font-size: 12px !important;
		justify-self: start;
	}
}
.install-app-status {
	margin: 4px 14px 0;
	color: #b8c6bd;
	font-size: 12px;
	text-align: right;
}


/* Table-balancing recommendation toast */

	.table-balance-toast {
		position: fixed;
		right: 22px;
		bottom: 22px;
		z-index: 1200;
		width: min(440px, calc(100vw - 32px));
		padding: 15px 16px;
		border: 1px solid #59675e;
		border-radius: 12px;
		background: #20282a;
		color: #edf1ee;
		box-shadow: 0 14px 42px rgba(0, 0, 0, .42);
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 14px;
	}
	.table-balance-toast-copy { min-width: 0; display: grid; gap: 4px; }
	.table-balance-toast-copy strong { color: #dce9df; font-size: 13px; }
	.table-balance-toast-copy span { color: #e8ece9; font-size: 12px; line-height: 1.4; }
	.table-balance-toast-copy small { color: #aab6ae; font-size: 10px; overflow-wrap: anywhere; }
	.table-balance-toast-actions { display: flex; flex: 0 0 auto; gap: 7px; }
	.table-balance-toast-actions button { min-height: 34px; padding: 7px 10px; border-radius: 7px; font-size: 11px; font-weight: 800; cursor: pointer; }
	.balance-toast-dismiss { border: 1px solid #4b555a; background: #2b3337; color: #d6ddda; }
	.balance-toast-accept { border: 1px solid #66816f; background: #365342; color: #f0f6f1; }
	@media (max-width: 600px) {
		.table-balance-toast { right: 12px; bottom: 12px; width: calc(100vw - 24px); align-items: flex-start; flex-direction: column; }
		.table-balance-toast-actions { align-self: flex-end; }
	}


	/* Allow the full blind structure to scroll independently of the fixed app shell. */
	main:has(.compact-levels) {
		overflow-y: auto !important;
		overflow-x: hidden;
		min-height: 0;
		overscroll-behavior-y: contain;
		-webkit-overflow-scrolling: touch;
	}
	main:has(.compact-levels) > .compact-levels {
		flex: 0 0 auto;
		min-height: min-content;
		margin-bottom: 12px;
	}


	/* Players tab: keep the roster as the scrolling area and the add form anchored below it. */
	.players-workspace {
		height: 100%;
		max-height: 100%;
		min-height: 0;
		gap: 12px;
	}
	.players-roster {
		flex: 1 1 0;
		height: auto;
		max-height: none;
		min-height: 0;
	}
	.players-roster-list {
		min-height: 0;
	}
	.players-add-panel {
		position: relative;
		z-index: 2;
		flex: 0 0 auto;
		margin-top: 0;
		box-shadow: 0 -8px 20px rgba(0, 0, 0, .12);
	}
	@media (max-width: 760px) {
		.players-workspace {
			height: 100%;
			max-height: 100%;
			gap: 10px;
		}
		.players-roster {
			flex: 1 1 0;
			height: auto;
			max-height: none;
			min-height: 0;
		}
		.players-add-panel {
			flex: 0 0 auto;
		}
	}


	.balance-layout-option {
		display: grid;
		grid-template-columns: 1fr auto;
		gap: 5px 12px;
		width: 100%;
		margin: 10px 0;
		padding: 14px;
		border: 1px solid #46534b;
		border-radius: 10px;
		background: #20282a;
		color: #edf1ee;
		text-align: left;
		cursor: pointer;
	}
	.balance-layout-option:hover { border-color: #8fa99a; background: #293431; }
	.balance-layout-option strong { font-size: 15px; }
	.balance-layout-option span { grid-column: 1; color: #c1ccc4; font-size: 12px; }
	.balance-layout-option small { grid-column: 2; grid-row: 1 / span 2; align-self: center; color: #aab6ae; font-size: 11px; }
	.balance-choice-cancel {
		min-height: 38px;
		padding: 8px 14px;
		border: 1px solid #4b555a;
		border-radius: 8px;
		background: #2b3337;
		color: #d6ddda;
		font-weight: 700;
		cursor: pointer;
	}



	/* Desktop containment: keep the timer within the app column rather than
	   expanding to 100vw (which includes the scrollbar on desktop browsers). */
	.director-dashboard {
		width: 100% !important;
		max-width: 100% !important;
		margin-left: 0 !important;
		margin-right: 0 !important;
		min-width: 0;
	}
	.director-players,
	.director-player-list,
	.director-player-swipe,
	.director-player-row,
	.director-player-identity {
		min-width: 0;
		max-width: 100%;
		box-sizing: border-box;
	}
	.director-player-row {
		width: 100%;
	}
	.director-player-identity strong {
		flex: 1 1 auto;
		min-width: 0;
		max-width: 100%;
		overflow-wrap: anywhere;
		word-break: break-word;
	}
	/* Give the desktop action toolbar a consistent inset from the viewport edge. */
	.header {
		box-sizing: border-box;
		padding: 16px 18px 12px;
	}
	@media (max-width: 700px) {
		.header {
			padding: 0 12px 12px;
		}
	}

  /* Minimal venue dashboard */
  .home-dashboard { width:100%; max-width:1400px; margin:0 auto; padding:8px 0 28px; display:flex; flex-direction:column; gap:14px; box-sizing:border-box; }
  .home-dashboard-heading { padding:8px 2px 5px; }
  .home-dashboard-grid { display:grid; grid-template-columns:minmax(280px,0.78fr) minmax(0,1.22fr); align-items:stretch; gap:14px; min-height:0; }
  .home-dashboard-controls { display:flex; flex-direction:column; gap:14px; min-width:0; }
  .home-dashboard-controls > .home-control-card { flex:0 0 auto; }
  .home-dashboard-grid > .home-standings-card { min-width:0; min-height:520px; }
  .home-dashboard-heading h1 { margin:5px 0 0; color:#F1EEE9; font-size:clamp(24px,3vw,32px); font-weight:650; letter-spacing:-.035em; }
  .home-eyebrow { color:#AAA5A0; font-size:10px; font-weight:750; letter-spacing:.12em; }
  .home-control-card { padding:19px 20px; border:1px solid #38363b; border-radius:10px; background:#222225; }
  .home-control-main { display:flex; align-items:center; justify-content:space-between; gap:14px; }
  .home-control-main h2 { margin:6px 0 0; color:#F1EEE9; font-size:19px; font-weight:600; letter-spacing:-.02em; }
  .home-control-main p { margin:6px 0 0; color:#AAA5A0; font-size:12px; line-height:1.45; }
  .home-status { display:inline-flex; align-items:center; gap:7px; flex:0 0 auto; padding:7px 10px; border:1px solid #444247; border-radius:999px; color:#AAA5A0; font-size:9px; font-weight:800; letter-spacing:.08em; }
  .home-status > span { width:7px; height:7px; border-radius:50%; background:#706D70; }
  .home-status.status-live { border-color:#526c59; color:#b8d0bd; }.home-status.status-live > span { background:#75ad83; }
  .home-status.status-paused { border-color:#76574a; color:#d8b3a3; }.home-status.status-paused > span { background:#b98268; }
  .home-primary-action,.home-secondary-action { display:flex; align-items:center; justify-content:space-between; width:100%; min-height:42px; margin-top:17px; padding:0 13px; border:1px solid #A65A4F; border-radius:7px; background:#98483D; color:#F1EEE9; font-size:12px; font-weight:650; text-align:left; cursor:pointer; }
  .home-primary-action:hover { background:#B65345; }
  .home-secondary-action { border-color:#514047; background:#302629; color:#E0B1A6; }
  .home-secondary-action:hover { border-color:#765149; background:#392d30; }
  .home-primary-action span,.home-secondary-action span { font-size:17px; }
  .home-standings-card { padding-bottom:10px; }
  .home-standings-heading { display:flex; align-items:flex-end; justify-content:space-between; gap:12px; margin-bottom:12px; }
  .home-standings-heading h2 { margin:5px 0 0; color:#F1EEE9; font-size:18px; font-weight:600; }
  .home-updated { color:#858087; font-size:10px; white-space:nowrap; }
  .home-standings-table-wrap { max-height:calc(100vh - 245px); min-height:440px; overflow:auto; border-top:1px solid #38363b; }
  .home-standings-table { width:100%; border-collapse:collapse; text-align:left; }
  .home-standings-table th { position:sticky; top:0; z-index:1; padding:9px 8px; background:#222225; color:#858087; font-size:9px; font-weight:750; letter-spacing:.08em; text-transform:uppercase; }
  .home-standings-table td { padding:10px 8px; border-top:1px solid #343237; color:#AAA5A0; font-size:11px; font-variant-numeric:tabular-nums; }
  .home-standings-table td:first-child { width:32px; color:#858087; }
  .home-standings-table td:nth-child(3),.home-standings-table td:last-child { text-align:right; }
  .home-standing-name { color:#F1EEE9; font-weight:550; }
  .home-standing-link { text-decoration:none; text-underline-offset:3px; }
  .home-standing-link:hover { color:#E0B1A6; text-decoration:underline; }
  .home-standing-link:focus-visible { outline:2px solid #B65345; outline-offset:3px; border-radius:2px; }
  .home-qualification { display:inline-block; margin-left:7px; padding:2px 5px; border-radius:3px; background:#302629; color:#d9a196; font-size:8px; font-weight:700; text-transform:uppercase; }
  .home-standing-points { color:#F1EEE9!important; font-weight:650; }
  .home-standings-message { margin:12px 0; color:#AAA5A0; font-size:12px; line-height:1.5; }
  @media (max-width:900px) {
    .home-dashboard-grid { grid-template-columns:minmax(0,1fr); }
    .home-dashboard-grid > .home-standings-card { min-height:0; }
    .home-standings-table-wrap { max-height:55vh; min-height:260px; }
  }
  @media (max-width:700px) {
    .home-dashboard { gap:10px; padding-top:2px; }
    .home-control-card { padding:16px; }
    .home-control-main h2 { font-size:17px; }
  }

  /* Keep control labels crisp and medium-weight across platforms. */
  button { font-family: inherit; font-weight: 600; -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale; }
</style>

