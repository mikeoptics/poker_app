<script>
	import { onMount } from 'svelte';
	import { pointsForPlace } from '#lib/redtooth.js';

	let {
		venueId,
		venueName,
		players = [],
		payouts = [],
		selectedWeek = null,
		startInHistoryMode = false,
		onSelectWeek = () => {},
		onClose = () => {}
	} = $props();

	let weeks = $state([]);
	let recordedWeeks = $state([]);
	let editingWeek = $state(false);
	let editSelectedWeek = $state(null);
	let editPlayers = $state([]);
	let savingEdits = $state(false);
	let loadingWeeks = $state(true);
	let weeksError = $state('');
	let selected = $state();
	let submitting = $state(false);
	let showTdLogin = $state(false);
	let tdUsername = $state('');
	let tdPassword = $state('');
	let submitError = $state('');
	let submitStatus = $state('');
	let sharing = $state(false);
	let shareStatus = $state('');

	const placementOptions = Array.from({ length: 101 }, (_, index) => index);

	async function readApiResponse(response, action) {
		const text = await response.text();
		const contentType = response.headers.get('content-type') || '';
		if (!contentType.includes('application/json')) {
			const preview = text.replace(/\\s+/g, ' ').slice(0, 180);
			if (/<!doctype\\s+html|<html/i.test(text)) {
				throw new Error(`${action}: the server returned an HTML page instead of JSON (HTTP ${response.status}). This usually means the API request was redirected to a login page or the deployed app is serving its fallback page. ${preview}`);
			}
			throw new Error(`${action}: expected JSON but received ${contentType || 'an unknown response'} (HTTP ${response.status}). ${preview}`);
		}
		try { return JSON.parse(text); }
		catch { throw new Error(`${action}: the server returned invalid JSON (HTTP ${response.status}). ${text.slice(0, 180)}`); }
	}

	const finishingOrder = $derived([...players]
		.map((player) => ({
			...player,
			position: Number(player.eliminationPosition ?? player.position ?? 0)
		}))
		.filter((player) => player.position > 0)
		.sort((a, b) => a.position - b.position));

	function money(value) {
		return new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP', maximumFractionDigits: 2 }).format(Number(value) || 0);
	}

	onMount(async () => {
		try {
			if (startInHistoryMode) {
				editingWeek = true;
			} else if (selectedWeek) {
				selected = selectedWeek;
				if (selectedWeek.submittedAt) submitStatus = 'Results were already submitted to Redtooth.';
			}
			const response = await fetch('/api/redtooth?mode=weeks');
			const data = await readApiResponse(response, 'Redtooth request failed');
			if (!response.ok || !data.ok) throw new Error(data.error || 'Unable to load Redtooth weeks.');
			weeks = data.weeks ?? [];
			recordedWeeks = data.recordedWeeks ?? [];
		} catch (error) {
			weeksError = error instanceof Error ? error.message : 'Unable to load Redtooth weeks.';
		} finally {
			loadingWeeks = false;
		}
	});

	async function chooseWeek(week) {
		submitError = '';
		try {
			await onSelectWeek(week);
			selected = week;
		} catch (error) {
			submitError = error instanceof Error ? error.message : 'Unable to select this week.';
		}
	}

	function openPreviousWeekEditor() {
		editingWeek = true;
		editSelectedWeek = null;
		submitError = '';
		submitStatus = '';
	}

	function choosePreviousWeek(week) {
		editSelectedWeek = week;
		editPlayers = (week.players ?? []).map((player) => ({ ...player }));
		submitError = '';
		submitStatus = '';
	}

	function updateEditPosition(redtoothId, value) {
		const position = Number(value);
		editPlayers = editPlayers.map((player) => player.redtoothId === redtoothId
			? { ...player, position: Number.isInteger(position) ? position : 0 }
			: player);
	}

	async function savePreviousWeekEdits() {
		if (!editSelectedWeek?.gameId || savingEdits) return;
		const assigned = editPlayers.map((player) => Number(player.position)).filter((position) => position > 0);
		if (new Set(assigned).size !== assigned.length) {
			submitError = 'Each player must have a different finishing position.';
			return;
		}
		if (!assigned.length) {
			submitError = 'At least one player must have a finishing position.';
			return;
		}
		if (!window.confirm(`Save the corrected placements for ${editSelectedWeek.label} to Redtooth? This will overwrite the existing results.`)) return;
		savingEdits = true;
		submitError = '';
		submitStatus = '';
		try {
			const response = await fetch('/api/redtooth', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					mode: 'edit',
					gameId: editSelectedWeek.gameId,
					results: editPlayers.map((player) => ({ redtoothId: player.redtoothId, position: player.position }))
				})
			});
			const data = await response.json();
			if (!response.ok || !data.ok) throw new Error(data.error || 'Redtooth rejected the corrected placements.');
			submitStatus = 'Previous week placements updated in Redtooth.';
		} catch (error) {
			submitError = error instanceof Error ? error.message : 'Unable to update previous week placements.';
		} finally {
			savingEdits = false;
		}
	}

	function submitResults() {
		if (selected?.demoMode || !selected?.gameId || submitting) return;
		submitError = '';
		submitStatus = '';
		tdUsername = '';
		tdPassword = '';
		showTdLogin = true;
	}

	async function confirmTdLoginAndSubmit() {
		if (!tdUsername.trim() || !tdPassword || submitting) {
			submitError = 'Enter your Redtooth Tournament Director username and password.';
			return;
		}
		submitting = true;
		submitError = '';
		submitStatus = '';
		try {
			const loginResponse = await fetch('/api/td/login', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ username: tdUsername.trim(), password: tdPassword })
			});
			const loginData = await readApiResponse(loginResponse, 'Redtooth login failed');
			if (!loginResponse.ok || !loginData.ok) throw new Error(loginData.error || 'Redtooth login failed.');
			if (String(loginData.venueId) !== String(venueId)) {
				await fetch('/api/td/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ logout: true }) });
				throw new Error('These Redtooth credentials belong to a different venue. No results were submitted.');
			}
			const response = await fetch('/api/redtooth', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					mode: 'submit',
					gameId: selected.gameId,
					results: finishingOrder.map((player) => ({ redtoothId: player.redtoothId, position: player.position }))
				})
			});
			const data = await readApiResponse(response, 'Redtooth submission failed');
			if (!response.ok || !data.ok) throw new Error(data.error || 'Redtooth rejected the results.');
			tdPassword = '';
			showTdLogin = false;
			submitStatus = 'Results submitted to Redtooth.';
		} catch (error) {
			tdPassword = '';
			submitError = error instanceof Error ? error.message : 'Unable to submit results.';
		} finally {
			submitting = false;
		}
	}

	async function shareResults() {
		if (selected?.demoMode || sharing || (!selected?.submittedAt && !submitStatus.includes('submitted'))) return;
		sharing = true;
		shareStatus = '';
		try {
			// Read both the saved week placements and refreshed league table
			// directly from Redtooth after submission. Never use local tournament
			// positions as a substitute for the website's recorded results.
			const resultsResponse = await fetch(`/api/redtooth?mode=share-results&gameId=${encodeURIComponent(selected.gameId)}`);
			const resultsData = await readApiResponse(resultsResponse, 'Loading submitted Redtooth results failed');
			if (!resultsResponse.ok || !resultsData.ok) throw new Error(resultsData.error || 'Unable to load submitted Redtooth results.');
			const todayRows = resultsData.weekPlayers ?? [];
			const leaguePlayers = [...(resultsData.leaguePlayers ?? [])].sort((a, b) => Number(a.position) - Number(b.position));
			if (!todayRows.length) throw new Error('Redtooth returned no saved finishing positions for this week.');
			if (!leaguePlayers.length) throw new Error('Redtooth returned no updated league scores to share.');
			const width = 1600;
			const padding = 64;
			const gap = 48;
			const columnWidth = (width - padding * 2 - gap) / 2;
			const leftX = padding;
			const rightX = padding + columnWidth + gap;
			const rowHeight = 48;
			const headerHeight = 230;
			const height = padding * 2 + headerHeight + Math.max(todayRows.length, leaguePlayers.length, 1) * rowHeight;
			const canvas = document.createElement('canvas');
			canvas.width = width;
			canvas.height = height;
			const ctx = canvas.getContext('2d');
			if (!ctx) throw new Error('Unable to create results image.');
			ctx.fillStyle = '#111519';
			ctx.fillRect(0, 0, width, height);
			ctx.fillStyle = '#F1EEE9';
			ctx.font = '800 46px system-ui, sans-serif';
			ctx.fillText(String(venueName || 'Poker tournament').slice(0, 38), padding, padding + 48);
			ctx.fillStyle = '#AAA5A0';
			ctx.font = '500 24px system-ui, sans-serif';
			ctx.fillText(String(selected?.label || 'Weekly results'), padding, padding + 92);
			ctx.fillText(new Intl.DateTimeFormat('en-GB', { dateStyle: 'long' }).format(new Date()), padding, padding + 128);
			ctx.fillStyle = '#8fa99a';
			ctx.font = '800 21px system-ui, sans-serif';
			ctx.fillText('SUBMITTED WEEK RESULTS', leftX, padding + 190);
			ctx.fillText('UPDATED LEAGUE TABLE', rightX, padding + 190);
			ctx.fillStyle = '#444247';
			ctx.fillRect(padding, padding + headerHeight - 20, width - padding * 2, 1);
			todayRows.forEach((player, index) => {
				const y = padding + headerHeight + index * rowHeight;
				ctx.fillStyle = index % 2 ? '#222225' : '#303034';
				ctx.fillRect(leftX, y, columnWidth, rowHeight);
				ctx.fillStyle = '#a9b5ad';
				ctx.font = '700 19px system-ui, sans-serif';
				ctx.fillText(String(player.position) + '.', leftX + 14, y + 31);
				ctx.fillStyle = '#f0f2f0';
				ctx.font = '600 20px system-ui, sans-serif';
				ctx.fillText(String(player.name || 'Player').slice(0, 28), leftX + 62, y + 31, columnWidth - 210);
				ctx.fillStyle = '#B65345';
				ctx.font = '700 19px system-ui, sans-serif';
				ctx.textAlign = 'right';
				const suffix = player.position === 1 ? 'st' : player.position === 2 ? 'nd' : player.position === 3 ? 'rd' : 'th';
				ctx.fillText(`${player.position}${suffix} · ${pointsForPlace(player.position)} pts`, leftX + columnWidth - 14, y + 31);
				ctx.textAlign = 'left';
			});
			leaguePlayers.forEach((player, index) => {
				const y = padding + headerHeight + index * rowHeight;
				if (index === 3 || index === 11) {
					ctx.fillStyle = '#B65345';
					ctx.fillRect(rightX, y - 2, columnWidth, 3);
				}
				ctx.fillStyle = index % 2 ? '#222225' : '#303034';
				ctx.fillRect(rightX, y, columnWidth, rowHeight);
				ctx.fillStyle = '#a9b5ad';
				ctx.font = '700 19px system-ui, sans-serif';
				ctx.fillText(String(player.position) + '.', rightX + 14, y + 31);
				ctx.fillStyle = '#f0f2f0';
				ctx.font = '600 20px system-ui, sans-serif';
				ctx.fillText(String(player.name || 'Player').slice(0, 27), rightX + 62, y + 31, columnWidth - 230);
				ctx.fillStyle = '#AAA5A0';
				ctx.font = '600 18px system-ui, sans-serif';
				ctx.textAlign = 'right';
				ctx.fillText(`${player.games ?? 0} games`, rightX + columnWidth - 110, y + 31);
				ctx.fillStyle = '#B65345';
				ctx.font = '700 19px system-ui, sans-serif';
				ctx.fillText(String(player.points ?? 0) + ' pts', rightX + columnWidth - 14, y + 31);
				ctx.textAlign = 'left';
			});
			const blob = await new Promise((resolve, reject) => canvas.toBlob((value) => value ? resolve(value) : reject(new Error('Could not export the results image.')), 'image/png'));
			const file = new File([blob], 'poker-weekly-results.png', { type: 'image/png' });
			if (navigator.share && (!navigator.canShare || navigator.canShare({ files: [file] }))) {
				await navigator.share({ files: [file] });
				shareStatus = 'Updated league standings shared.';
			} else {
				const url = URL.createObjectURL(blob);
				const link = document.createElement('a');
				link.href = url;
				link.download = 'poker-weekly-results.png';
				link.click();
				URL.revokeObjectURL(url);
				shareStatus = 'Updated league standings downloaded. Attach the image to your WhatsApp group.';
			}
		} catch (error) {
			shareStatus = error instanceof Error && error.name === 'AbortError' ? 'Sharing cancelled.' : error instanceof Error ? error.message : 'Unable to create or share the updated league standings image.';
		} finally {
			sharing = false;
		}
	}
</script>

<dialog open class="workflow" aria-labelledby="workflow-title" onclick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
	<div class="panel" onclick={(event) => event.stopPropagation()}>
		<button class="close-button" type="button" aria-label="Close results" onclick={onClose}>×</button>
		{#if !selected && !editingWeek}
			<p class="eyebrow">REDTOOTH · WEEKLY RECORD</p>
			<h2 id="workflow-title">Select the week to record</h2>
			<p class="intro">Choose the unsubmitted week for this tournament. Results will be linked to that Redtooth week.</p>
			<button class="week-option demo-option" onclick={() => chooseWeek({ demoMode: true, label: 'Demo mode' })}>
				<strong>None - Demo mode</strong>
				<small>NO LEAGUE UPDATE</small>
			</button>
			{#if loadingWeeks}
				<p class="muted">Loading available weeks…</p>
			{:else if weeksError}
				<p class="error" role="alert">{weeksError}</p>
				<button class="secondary" onclick={() => location.reload()}>Retry</button>
			{:else if weeks.length === 0}
				<p class="muted">Redtooth has not returned any available weeks for this season.</p>
			{:else}
				<div class="week-list">
					{#each weeks as week (week.gameId)}
						<button class="week-option" onclick={() => chooseWeek(week)}>
							<strong>Week {week.weekNumber}</strong>
							<span>{week.dateLabel}</span>
							<small>{week.statusLabel}</small>
						</button>
					{/each}
				</div>
			{/if}
			<div class="previous-weeks-entry">
				<p class="eyebrow">HISTORICAL RESULTS</p>
				<p class="muted">Correct placements for weeks already recorded in the current Redtooth season.</p>
				<button class="secondary" onclick={openPreviousWeekEditor}>Edit previous week placements</button>
			</div>
		{:else if !selected && editingWeek}
			<p class="eyebrow">REDTOOTH · CURRENT SEASON</p>
			{#if !editSelectedWeek}
				<h2 id="workflow-title">Edit previous results</h2>
				<p class="intro">Select a week already recorded in the current season. Previous seasons are not available here.</p>
				{#if loadingWeeks}
					<p class="muted">Loading recorded weeks…</p>
				{:else if weeksError}
					<p class="error" role="alert">{weeksError}</p>
				{:else if recordedWeeks.length === 0}
					<p class="muted">There are no recorded weeks available to edit in the current season.</p>
				{:else}
					<div class="week-list">
						{#each recordedWeeks as week (week.gameId)}
							<button class="week-option" onclick={() => choosePreviousWeek(week)}>
								<strong>Week {week.weekNumber}</strong>
								<span>{week.dateLabel}</span>
								<small>EDIT PLACEMENTS</small>
							</button>
						{/each}
					</div>
				{/if}
			{:else}
				<h2 id="workflow-title">Week {editSelectedWeek.weekNumber} placements</h2>
				<p class="intro">{editSelectedWeek.dateLabel} · Change the finishing position beside each player.</p>
				<div class="edit-results-list">
					<div class="edit-result-row edit-result-head"><span>Player</span><span>Place</span></div>
					{#each editPlayers as player (player.redtoothId)}
						<div class="edit-result-row">
							<strong>{player.name}</strong>
							<select aria-label={`Finishing position for ${player.name}`} value={String(player.position)} onchange={(event) => updateEditPosition(player.redtoothId, event.currentTarget.value)}>
								<option value="0">Not placed</option>
								{#each placementOptions.slice(1) as position}
									<option value={String(position)}>{position}{position === 1 ? 'st' : position === 2 ? 'nd' : position === 3 ? 'rd' : 'th'}</option>
								{/each}
							</select>
						</div>
					{/each}
				</div>
				<p class="muted">Each finishing position can only be assigned once. Selecting “Not placed” removes that player from the scoring positions.</p>
			{/if}
			{#if submitError}<p class="error" role="alert">{submitError}</p>{/if}
			{#if submitStatus}<p class="success" role="status">{submitStatus}</p>{/if}
			<div class="actions">
				{#if editSelectedWeek}
					<button class="primary" onclick={savePreviousWeekEdits} disabled={savingEdits}>{savingEdits ? 'Saving…' : 'Save corrected placements'}</button>
					<button class="secondary" onclick={() => { editSelectedWeek = null; submitError = ''; submitStatus = ''; }}>Back to weeks</button>
				{:else}
					<button class="secondary" onclick={() => { editingWeek = false; }}>Back to weekly recording</button>
				{/if}
			</div>
		{:else}
			<p class="eyebrow">{selected.demoMode ? 'DEMO MODE' : 'TOURNAMENT COMPLETE'}</p>
			<h2 id="workflow-title">Final positions</h2>
			<p class="intro">{venueName} · {selected.label}</p>
			{#if selected.demoMode}
				<p class="muted">This game is running in demo mode. No Redtooth league points, attendance or results will be recorded.</p>
			{/if}
			<div class="results-table">
				<div class="result-row result-head"><span>Place</span><span>Player</span><span>Payout</span></div>
				{#each finishingOrder as player (player.id)}
					<div class="result-row">
						<strong>{player.position}</strong>
						<span>{player.name}</span>
						<strong class="payout">{money(payouts.find((item) => Number(item.place) === player.position)?.amount ?? 0)}</strong>
					</div>
				{/each}
			</div>
			{#if submitError}<p class="error" role="alert">{submitError}</p>{/if}
			{#if submitStatus}<p class="success" role="status">{submitStatus}</p>{/if}
			{#if shareStatus}<p class="muted" role="status">{shareStatus}</p>{/if}
			{#if showTdLogin}
				<div class="td-login-backdrop">
					<div class="td-login" role="group" aria-labelledby="td-login-title">
						<h3 id="td-login-title">Submit {selected.label} to Redtooth</h3>
						<p class="muted">Log in with your Redtooth Tournament Director details to confirm and submit these finishing positions for <strong>{selected.label}</strong>.</p>
						<label>Redtooth username
							<input type="text" autocomplete="username" bind:value={tdUsername} disabled={submitting} />
						</label>
						<label>Redtooth password
							<input type="password" autocomplete="current-password" bind:value={tdPassword} disabled={submitting} />
						</label>
						{#if submitError}<p class="error" role="alert">{submitError}</p>{/if}
						<div class="actions">
							<button class="primary" onclick={confirmTdLoginAndSubmit} disabled={submitting}>{submitting ? 'Signing in and submitting…' : 'Confirm and submit results'}</button>
							<button class="secondary" onclick={() => { showTdLogin = false; tdPassword = ''; submitError = ''; }} disabled={submitting}>Cancel</button>
						</div>
					</div>
				</div>
			{/if}

			{#if !selected.demoMode}
				<div class="actions">
					<button class="primary" onclick={submitResults} disabled={submitting || Boolean(selected?.submittedAt) || Boolean(submitStatus)}>{submitting ? 'Submitting…' : submitStatus ? 'Submitted to Redtooth' : 'Submit to Redtooth'}</button>
					<button class="secondary" onclick={shareResults} disabled={sharing || (!selected?.submittedAt && !submitStatus.includes('submitted'))}>{sharing ? 'Loading league scores…' : 'Share updated league scores to WhatsApp'}</button>
				</div>
			{/if}
		{/if}
	</div>
</dialog>

<style>
	.workflow{position:fixed;inset:0;z-index:1500;display:grid;place-items:center;width:100%;height:100%;max-width:none;max-height:none;margin:0;padding:16px;border:0;background:rgba(0,0,0,.78);color:inherit;overflow:auto}
	.panel{position:relative;width:min(720px,100%);max-height:min(92dvh,900px);overflow:auto;padding:clamp(20px,4vw,36px);border:1px solid #444247;border-radius:16px;background:#222225;color:#F1EEE9;box-shadow:0 24px 80px #0009}
	.close-button{position:absolute;top:14px;right:16px;width:40px;height:40px;border:0;border-radius:8px;background:transparent;color:#F1EEE9;font-size:32px;line-height:1;cursor:pointer}
	.close-button:hover{background:#38383d}
	.eyebrow{margin:0 0 9px;color:#98483D;font-size:11px;font-weight:800;letter-spacing:.14em}
	h2{margin:0;font-size:clamp(24px,5vw,34px);letter-spacing:-.04em}
	.intro,.muted{color:#AAA5A0;line-height:1.5}
	.week-list{display:grid;gap:8px;margin-top:20px}
	.previous-weeks-entry{margin-top:26px;padding-top:18px;border-top:1px solid #444247}
	.previous-weeks-entry .eyebrow{margin-bottom:4px}
	.previous-weeks-entry .muted{margin:5px 0 12px;font-size:13px}
	.edit-results-list{margin:20px 0;border-top:1px solid #444247}
	.edit-result-row{display:grid;grid-template-columns:minmax(0,1fr) 130px;gap:14px;align-items:center;padding:10px 8px;border-bottom:1px solid #303034}
	.edit-result-row strong{min-width:0;overflow-wrap:anywhere;font-size:14px}
	.edit-result-head{color:#AAA5A0;font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:.08em}
	.edit-result-row select{width:100%;min-height:40px;padding:7px 10px;border:1px solid #444247;border-radius:7px;background:#171719;color:#F1EEE9}

	.week-option{display:grid;grid-template-columns:100px 1fr auto;align-items:center;gap:12px;padding:15px;border:1px solid #444247;border-radius:9px;background:#303034;color:#F1EEE9;text-align:left;cursor:pointer}
	.week-option:hover{border-color:#98483D}.week-option small{color:#98483D;text-transform:uppercase;font-size:10px;font-weight:800}
	.demo-option{display:grid;width:100%;box-sizing:border-box;grid-template-columns:1fr auto;margin-top:8px;border-color:#98483D;background:#292326}.demo-option small{color:#AAA5A0!important}
	.results-table{margin:20px 0;border-top:1px solid #444247}
	.result-row{display:grid;grid-template-columns:72px minmax(0,1fr) 110px;gap:10px;align-items:center;padding:12px 8px;border-bottom:1px solid #30373d}
	.result-head{color:#AAA5A0;font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:.08em}
	.result-row span{overflow-wrap:anywhere}.payout{text-align:right;color:#B65345;font-variant-numeric:tabular-nums}
	.td-login-backdrop{position:fixed;inset:0;z-index:2;display:grid;place-items:center;padding:18px;background:rgba(0,0,0,.78)}
	.td-login{display:grid;gap:12px;width:min(460px,100%);padding:22px;border:1px solid #66534e;border-radius:12px;background:#19191b;box-shadow:0 20px 60px #000b}
	.td-login h3{margin:0;font-size:19px}
	.td-login p{margin:0;font-size:13px;line-height:1.5}
	.td-login h3{margin:0;font-size:17px}
	.td-login p{margin:0;font-size:13px}
	.td-login label{display:grid;gap:6px;color:#D8D2CC;font-size:13px;font-weight:700}
	.td-login input{width:100%;min-height:44px;padding:10px 12px;border:1px solid #555158;border-radius:8px;background:#101012;color:#F1EEE9;font:inherit}
	.actions{display:flex;flex-wrap:wrap;gap:10px;margin-top:20px}
	button{font:inherit;cursor:pointer}
	.primary,.secondary{min-height:44px;padding:10px 16px;border-radius:8px;font-weight:800}
	.primary{border:1px solid #98483D;background:#98483D;color:#F1EEE9}.secondary{border:1px solid #58635d;background:#27332d;color:#F1EEE9}
	button:disabled{opacity:.55;cursor:wait}.text-button{margin-top:18px;padding:8px 0;border:0;background:transparent;color:#AAA5A0}
	.error{color:#efaaaa}.success{color:#9bd5a8}
	@media(max-width:520px){.week-option{grid-template-columns:1fr auto}.week-option small{grid-column:1/-1}.result-row{grid-template-columns:48px minmax(0,1fr) 82px}.actions{flex-direction:column}.actions button{width:100%}}

  /* Keep control labels crisp and medium-weight across platforms. */
  button { font-family: inherit; font-weight: 600; -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale; }
</style>