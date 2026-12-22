<script>
	import { onMount } from 'svelte';
	/** @type {any} */
	let scan = $state({ status: 'idle', venues: [], venueCount: 0, playerCount: 0, checked: 0, nextId: 1, currentWeek: 1, scanning: false, active: false, lastError: '', lastSuccessAt: null });
	/** @type {any} */
	let network = $state({ status: 'idle', venueCount: 0, playerCount: 0, lastSuccessAt: null, run: null, active: false });
	let leaderboard = $state({ total: 0, standings: [] });
	let leaderboardSearch = $state('');
	let leaderboardVenueId = $state('');
	let leaderboardLoading = $state(true);
	let leaderboardError = $state('');
	let playerHistory = $state(null);
	let historyLoading = $state(false);
	let historyError = $state('');
	let loading = $state(true);
	let error = $state('');
	let refreshing = $state(false);
	let search = $state('');
	/** @type {ReturnType<typeof setInterval> | undefined} */
	let pollTimer;
	let networkTimer;

	async function loadScan(force = false) {
		if (force) refreshing = true;
		try {
			const response = await fetch('/api/admin/venues');
			const data = await response.json();
			if (!response.ok || !data.ok) throw new Error(data.error || 'Unable to load venue scan.');
			scan = data;
			error = '';
		} catch (e) {
			error = e instanceof Error ? e.message : 'Unable to load venue scan.';
		} finally {
			loading = false;
			refreshing = false;
		}
	}

	async function loadNetwork(start = false) {
		try {
			const response = await fetch('/api/admin/network-scan', { method: start ? 'POST' : 'GET' });
			const data = await response.json();
			if (!response.ok || !data.ok) throw new Error(data.error || 'Unable to load network scan.');
			network = data;
		} catch (e) {
			error = e instanceof Error ? e.message : 'Unable to load network scan.';
		}
	}

	async function loadLeaderboard() {
		leaderboardLoading = true;
		try {
			const params = new URLSearchParams({ limit: '200' });
			if (leaderboardSearch.trim()) params.set('q', leaderboardSearch.trim());
			if (leaderboardVenueId) params.set('venueId', leaderboardVenueId);
			const response = await fetch('/api/admin/global-rankings?' + params);
			const data = await response.json();
			if (!response.ok || !data.ok) throw new Error(data.error || 'Unable to load global rankings.');
			leaderboard = data;
			leaderboardError = '';
		} catch (e) {
			leaderboardError = e instanceof Error ? e.message : 'Unable to load global rankings.';
		} finally {
			leaderboardLoading = false;
		}
	}

	async function loadPlayerHistory(player) {
		historyLoading = true;
		historyError = '';
		playerHistory = null;
		try {
			const response = await fetch('/api/admin/player-history?id=' + encodeURIComponent(player.redtoothId), {
				headers: { accept: 'application/json' },
				cache: 'no-store'
			});
			const data = await response.json().catch(() => ({}));
			if (!response.ok || !data.ok) throw new Error(data.error || `History request failed (HTTP ${response.status}).`);
			playerHistory = data;
		} catch (e) {
			historyError = e instanceof Error ? e.message : 'Unable to load player history.';
		} finally {
			historyLoading = false;
		}
	}

	async function logout() {
		await fetch('/api/admin/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ logout: true }) });
		location.href = '/admin/login';
	}

	const scannedVenues = $derived(scan.venues.filter((venue) => venue.lastScannedAt).length);
	const venueErrors = $derived(scan.venues.filter((venue) => venue.lastError).length);

	const filteredVenues = $derived(scan.venues.filter((venue) => {
		const term = search.trim().toLowerCase();
		return !term || String(venue.venueId).includes(term) || venue.venueName.toLowerCase().includes(term);
	}));

	onMount(() => {
		void loadScan();
		void loadNetwork();
		void loadLeaderboard();
		networkTimer = setInterval(() => { void loadNetwork(); void loadLeaderboard(); }, 30000);
		pollTimer = setInterval(() => {
			// Poll only while a scan is actually running. The old idle check
			// caused the directory endpoint to be requested every two seconds
			// indefinitely, making the admin page appear to keep refreshing.
			if (scan.active || scan.status === 'running') void loadScan();
		}, 5000);
		return () => { clearInterval(pollTimer); clearInterval(networkTimer); };
	});
</script>

<svelte:head><title>Venue administration · Stacks</title><meta name="robots" content="noindex,nofollow" /></svelte:head>

<div class="admin-shell">
	<header>
		<div><p class="eyebrow">STACKS / ADMIN</p><h1>Redtooth venues</h1><p class="muted">Season {scan.season ?? '—'} · Week {scan.currentWeek ?? '—'} of 13</p></div>
		<div class="actions"><button class="secondary" onclick={() => loadScan()} disabled={refreshing}>{refreshing ? 'Refreshing…' : 'Refresh directory'}</button><button class="quiet" onclick={logout}>Sign out</button></div>
	</header>

	{#if error}<p class="error">{error}</p>{/if}
	<section class="network-panel">
		<div>
			<p class="eyebrow">REDTOOTH NETWORK DATABASE</p>
			<h2>Global player data</h2>
			<p class="muted">Weekly scan of the full Redtooth venue directory and player results.</p>
		</div>
		<div class="network-actions">
			<div class="network-stats">
				<span><strong>{(network.venueCount ?? 0).toLocaleString('en-GB')}</strong> venues</span>
				<span><strong>{(network.playerCount ?? 0).toLocaleString('en-GB')}</strong> players</span>
				<span><strong>{network.status === 'running' ? 'Scanning' : network.status === 'complete' ? (network.run?.errorCount ? 'Complete with errors' : 'Up to date') : network.status}</strong> status</span>
			</div>
			<button class="secondary" onclick={() => loadNetwork(true)} disabled={network.active}>Run network scan</button>
		</div>
		{#if network.run}
			{#if network.run.lastError}<p class="network-progress">Last error: {network.run.lastError}</p>{/if}
			<p class="network-progress">{network.run.phase} · {(network.run.venuesScanned ?? 0).toLocaleString('en-GB')} / {(network.run.venuesTotal ?? 0).toLocaleString('en-GB')} · {(network.run.graphsUpdated ?? 0).toLocaleString('en-GB')} player graphs · {network.run.errorCount} errors</p>
		{/if}
		<p class="network-progress">Last successful update: {network.lastSuccessAt ? new Date(network.lastSuccessAt).toLocaleString('en-GB') : 'Not yet completed'}{network.lastSeason ? ' · Season ' + network.lastSeason : ''}</p>
	</section>

	<section class="leaderboard-panel">
		<div class="table-heading">
			<div><p class="eyebrow">STACKS GLOBAL SKILL</p><h2>Global TrueSkill rankings</h2><p class="muted">{leaderboard.total.toLocaleString('en-GB')} rated players · conservative score (μ − 2σ){leaderboardVenueId ? ' · venue-specific rating' : ' · global rating'}</p></div>
			<div class="leaderboard-filters"><select bind:value={leaderboardVenueId} onchange={() => void loadLeaderboard()} aria-label="Filter rankings by venue"><option value="">All venues · Global ranking</option>{#each leaderboard.venues ?? [] as venue (venue.venueId)}<option value={venue.venueId}>{venue.venueName} ({venue.venueId})</option>{/each}</select><input bind:value={leaderboardSearch} oninput={() => void loadLeaderboard()} placeholder="Search player or Redtooth ID" aria-label="Search rankings" /></div>
		</div>
		{#if historyLoading}<p class="network-progress">Loading imported history…</p>{/if}
		{#if historyError}<p class="error">{historyError}</p>{/if}
		{#if playerHistory}
			<div class="history-panel">
				<div class="history-heading"><div><p class="eyebrow">PLAYER DATA DIAGNOSTIC</p><h3>{playerHistory.player.name} · {playerHistory.player.redtoothId}</h3></div><button type="button" class="quiet" onclick={() => { playerHistory = null; historyError = ''; }}>Close</button></div>
				<div class="network-stats history-stats"><span><strong>{playerHistory.summary.finishRecords}</strong> imported finishes</span><span><strong>{playerHistory.summary.graphSeasons}</strong> graph snapshots</span><span><strong>{playerHistory.summary.venues}</strong> venues</span><span><strong>{playerHistory.seasons.length}</strong> venue-seasons</span></div>
				{#if !playerHistory.seasons.length}<p class="empty">No graph snapshots or finishing records exist for this player.</p>{:else}
					{#each playerHistory.seasons as season}
						<div class="history-season">
							<div class="history-season-heading"><strong>{season.venueName} ({season.venueId}) · {season.yearId}/{season.season}</strong><span>{season.pointWeeks.length} scored weeks · last saved {season.lastUpdatedAt ? new Date(season.lastUpdatedAt).toLocaleDateString('en-GB') : '—'}</span></div>
							{#if !season.pointWeeks.length}<p class="muted">No positive weekly points in this graph.</p>{:else}
								{#each season.pointWeeks as week}
									<div class="allocation-week">
										<div class="allocation-summary"><strong>Week {week.weekNumber}</strong><span>{week.points} points · {week.position ? '#' + week.position : 'position unknown'} · {week.fieldSize} players</span><span>{week.importedPosition ? 'Imported finish #' + week.importedPosition : 'Not in imported finishes'}</span></div>
										<div class="table-wrap history-table-wrap"><table class="history-table allocation-table"><thead><tr><th>Rank</th><th>Player</th><th>Redtooth points</th><th>STACKS finish</th></tr></thead><tbody>
											{#each week.allocation as entry}
												<tr class:highlight-player={entry.redtoothId === playerHistory.player.redtoothId}><td class="number">#{entry.position}</td><td>{entry.name}</td><td class="number">{entry.points}</td><td class="number">{entry.position <= 8 ? '#' + entry.position : 'Outside top 8'}</td></tr>
											{/each}
										</tbody></table></div>
									</div>
								{/each}
							{/if}
						</div>
					{/each}
				{/if}
			</div>
		{/if}
		{#if leaderboardError}<p class="error">{leaderboardError}</p>
		{:else if leaderboardLoading}<p class="muted">Loading global rankings…</p>
		{:else if !leaderboard.standings.length}<div class="empty">No global ratings found. Run the network scan to calculate ratings from recorded tournament finishes.</div>
		{:else}
			<div class="table-wrap"><table class="rankings-table"><thead><tr><th>Rank</th><th>Player</th><th>TrueSkill</th><th>MikeMark</th><th>Games</th><th>Recent skill · 3 weeks</th><th>Status</th><th>Redtooth ID</th><th>History</th></tr></thead><tbody>
				{#each leaderboard.standings as player (player.redtoothId)}
					<tr><td class="number">{player.position ?? '—'}</td><td>{player.name}</td><td class="number rating-score">{player.rating.toFixed(2)}</td><td class="number">{player.mikeMark == null ? '—' : player.mikeMark.toFixed(2)}</td><td class="number">{player.games.toLocaleString('en-GB')}</td><td class="number">{player.recentSkill == null ? '—' : player.recentSkill.toFixed(2) + ' (' + player.recentSkillEvents + ')'}</td><td><span class="status" class:current={!player.provisional} class:behind={player.provisional}>{player.provisional ? 'Provisional' : 'Established'}</span></td><td class="number">{player.redtoothId}</td><td><button type="button" class="history-button" onclick={() => loadPlayerHistory(player)} disabled={historyLoading}>Inspect</button></td></tr>
				{/each}
			</tbody></table></div>
			{#if leaderboard.total > leaderboard.standings.length}<p class="network-progress">Showing the top {leaderboard.standings.length.toLocaleString('en-GB')} of {leaderboard.total.toLocaleString('en-GB')} matching players.</p>{/if}
		{/if}

	</section>
	{#if scan.lastError}<p class="warning">{scan.lastError}</p>{/if}

	<section class="stats">
		<div><span>Registered venues</span><strong>{(scan.venueCount ?? 0).toLocaleString('en-GB')}</strong></div>
		<div><span>Venues scanned</span><strong>{scannedVenues.toLocaleString('en-GB')}</strong></div>
		<div><span>Network scan</span><strong class:gold={scan.status === 'running'}>{scan.status === 'complete' ? 'Complete' : scan.status === 'running' ? 'In progress' : scan.status}</strong></div>
		<div><span>Scan errors</span><strong>{venueErrors.toLocaleString('en-GB')}</strong></div>
		<div><span>Players</span><strong>{(scan.playerCount ?? 0).toLocaleString('en-GB')}</strong></div>
	</section>

	<div class="table-heading"><h2>Venue directory</h2><input bind:value={search} placeholder="Search venue, day or ID" aria-label="Search venues" /></div>
	{#if loading}<p class="muted">Loading venue directory…</p>
	{:else if scan.active && !scan.venues.length}<div class="empty">Checking Redtooth venue IDs. The list will populate as valid venues are found.</div>
	{:else if !filteredVenues.length}<div class="empty">{scan.status === 'complete' ? 'No venues matched your search.' : 'No venues found yet.'}</div>
	{:else}
		<div class="table-wrap"><table><thead><tr><th>Venue</th><th>ID</th><th>Last scanned</th><th>Status</th></tr></thead><tbody>
			{#each filteredVenues as venue (venue.venueId)}
				<tr><td><a href={'/admin/' + venue.venueId}>{venue.venueName}</a>{#if venue.lastError}<p class="muted">{venue.lastError}</p>{/if}</td><td class="number">{venue.venueId}</td><td class="number">{venue.lastScannedAt ? new Date(venue.lastScannedAt).toLocaleString('en-GB') : 'Not scanned yet'}</td><td><span class="status" class:current={venue.uploadStatus === 'scanned'} class:behind={venue.uploadStatus === 'error'}>{venue.uploadStatus === 'scanned' ? 'Scanned' : venue.uploadStatus === 'error' ? 'Error' : 'Pending'}</span></td></tr>
			{/each}
		</tbody></table></div>
	{/if}
	<footer>{#if scan.lastSuccessAt}Global network data last updated {new Date(scan.lastSuccessAt).toLocaleString('en-GB')}.{:else}Venue directory is populated from the global Redtooth network database.{/if}</footer>
</div>

<style>
	:global(*){box-sizing:border-box}:global(body){margin:0;background:#171719;color:#F1EEE9;font-family:Inter,ui-sans-serif,system-ui,sans-serif}
	.admin-shell{max-width:1200px;margin:0 auto;padding:clamp(20px,4vw,48px)}
	header,.actions,.table-heading{display:flex;align-items:center;justify-content:space-between;gap:16px}
	header{margin-bottom:30px}.eyebrow{font-size:.7rem;letter-spacing:.15em;font-weight:800;color:#98483D}
	h1{font-size:clamp(2rem,5vw,3rem);letter-spacing:-.05em;margin:8px 0}.muted,footer{color:#AAA5A0}.muted{margin:0}
	.actions{flex-wrap:wrap}button{border:1px solid #444247;border-radius:8px;padding:10px 14px;background:#303034;color:#F1EEE9;cursor:pointer}button:disabled{opacity:.5;cursor:wait}.quiet{background:transparent;border-color:transparent;color:#AAA5A0}

	.leaderboard-panel{padding:20px;border:1px solid #444247;border-radius:12px;background:#222225;margin:24px 0}.leaderboard-panel .table-heading{margin:0 0 16px}.leaderboard-panel h2{font-size:1.2rem;margin:5px 0}.leaderboard-filters{display:flex;gap:10px;align-items:center;flex-wrap:wrap}.leaderboard-filters input{width:min(300px,100%)}.leaderboard-filters select{width:min(360px,100%);padding:11px 13px;border:1px solid #444247;border-radius:8px;background:#222225;color:#fff;font:inherit}.rankings-table{min-width:900px}.history-button{padding:6px 10px;font-size:.75rem}.history-panel{margin-top:18px;padding-top:18px;border-top:1px solid #444247}.history-heading{display:flex;justify-content:space-between;align-items:center;gap:12px}.history-heading h3{margin:4px 0 14px;font-size:1rem}.history-stats{margin:12px 0 18px}.history-table{min-width:680px}.history-table-wrap{margin-top:8px}.history-season{padding:14px 0;border-top:1px solid #444247}.history-season-heading,.allocation-summary{display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap}.history-season-heading span,.allocation-summary span{color:#AAA5A0;font-size:.78rem}.allocation-week{margin-top:14px}.allocation-summary{align-items:center;margin-bottom:7px}.allocation-table{min-width:560px}.allocation-table th,.allocation-table td{padding:9px 12px}.highlight-player{background:#38302d}.rating-score{font-weight:750;color:#F1EEE9}\n\t.network-panel{padding:20px;border:1px solid #444247;border-radius:12px;background:#222225;margin:24px 0}
	.network-panel h2{font-size:1.2rem;margin:5px 0}.network-actions{display:flex;align-items:center;justify-content:space-between;gap:16px;margin-top:16px;flex-wrap:wrap}
	.network-stats{display:flex;gap:24px;flex-wrap:wrap}.network-stats span{color:#AAA5A0;font-size:.8rem}.network-stats strong{display:block;color:#F1EEE9;font-size:1.25rem;font-variant-numeric:tabular-nums}
	.network-progress{margin:12px 0 0;color:#AAA5A0;font-size:.8rem}

	.stats{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:12px;margin:28px 0}.stats>div{padding:18px;border:1px solid #444247;border-radius:12px;background:#222225}.stats span,.stats strong{display:block}.stats span{color:#AAA5A0;font-size:.8rem}.stats strong{font-size:1.7rem;margin-top:7px}.gold{color:#98483D}
	.table-heading{margin:32px 0 14px}.table-heading h2{margin:0;font-size:1.15rem}input{width:min(320px,100%);padding:11px 13px;border:1px solid #444247;border-radius:8px;background:#222225;color:#fff;font:inherit}
	.table-wrap{overflow:auto;border:1px solid #444247;border-radius:12px}table{width:100%;border-collapse:collapse;min-width:680px}th,td{text-align:left;padding:14px 16px;border-bottom:1px solid #2b3035}th{font-size:.72rem;text-transform:uppercase;letter-spacing:.08em;color:#929ba3;background:#222225}tbody tr:last-child td{border-bottom:0}tbody tr:hover{background:#1b2024}td a{color:#F1EEE9;text-decoration:none;font-weight:650}td a:hover{color:#98483D}.number{font-variant-numeric:tabular-nums}
	.status{display:inline-block;padding:5px 9px;border-radius:20px;background:#444247;color:#c4cbd0;font-size:.76rem}.status.current{background:#18352a;color:#8ed0aa}.status.behind{background:#402323;color:#edaaaa}
	.empty{padding:36px;text-align:center;color:#AAA5A0;border:1px dashed #3b4249;border-radius:12px}.error,.warning{padding:12px 14px;border-radius:8px;background:#3c2525;color:#f0b4b4}.warning{background:#3c3423;color:#e4ca8b}footer{margin-top:20px;font-size:.8rem}
	@media(max-width:850px){.stats{grid-template-columns:repeat(3,minmax(0,1fr))}}@media(max-width:650px){header,.table-heading{align-items:flex-start;flex-direction:column}.stats{gap:8px}.stats>div{padding:12px}.stats strong{font-size:1.35rem}.table-heading input{width:100%}}

  /* Keep control labels crisp and medium-weight across platforms. */
  button { font-family: inherit; font-weight: 600; -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale; }
</style>
