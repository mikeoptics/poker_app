<script>
	import { onMount } from 'svelte';
	let { data } = $props();

	const venueId = $derived(data.venueId);
	const membershipId = $derived(data.membershipId);
	let profile = $state(null);
	let weeks = $state([]);
	let historicalResults = $state([]);
	let season = $state(null);
	let loading = $state(true);
	let error = $state('');
	let importingSkill = $state(false);
	let skillImportMessage = $state('');

	async function importSkillRating() {
		if (importingSkill) return;
		importingSkill = true;
		skillImportMessage = '';
		try {
			const response = await fetch('/api/redtooth', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ mode: 'importSkill', venueId: String(data.venueId ?? ''), membershipId: String(data.membershipId ?? '') })
			});
			const result = await response.json();
			if (!response.ok || !result.ok) throw new Error(result.error || 'Unable to import historical Redtooth results.');
			profile = { ...profile, skillRating: result.skillRating, skillImportStatus: result.message };
			skillImportMessage = result.message;
		} catch (err) {
			skillImportMessage = err instanceof Error ? err.message : 'Unable to import historical Redtooth results.';
		} finally {
			importingSkill = false;
		}
	}

	const scoredWeeks = $derived(weeks.filter((week) => Number(week.points) > 0));
	const maxPoints = $derived(Math.max(1, ...weeks.map((week) => Number(week.points) || 0)));

	onMount(async () => {
		// Read the dynamic route parameter directly when the page mounts. This
		// avoids issuing the API request with an uninitialised derived value.
		const requestedMembershipId = String(data.membershipId ?? '').trim();
		if (!/^\d+$/.test(requestedMembershipId) || Number(requestedMembershipId) <= 0) {
			error = 'This profile link does not contain a valid Redtooth membership ID.';
			loading = false;
			return;
		}
		try {
			const response = await fetch(`/api/redtooth?mode=player&membershipId=${encodeURIComponent(requestedMembershipId)}&venueId=${encodeURIComponent(String(data.venueId ?? ''))}`, { cache: 'no-store' });
			const result = await response.json();
			if (!response.ok || !result.ok) throw new Error(result.error || 'Unable to load this player’s season performance.');
			profile = result.player;
			weeks = result.weeks ?? [];
			historicalResults = result.historicalResults ?? [];
			season = result.season;
		} catch (err) {
			error = err instanceof Error ? err.message : 'Unable to load this player’s season performance.';
		} finally {
			loading = false;
		}
	});
</script>

<svelte:head>
	<title>{profile ? `${profile.name} · STACKS` : 'Player performance · STACKS'}</title>
	<meta name="robots" content="noindex" />
</svelte:head>

<main class="player-page">
	<header class="player-header">
		<a class="back-link" href={`/${venueId}`}>← Dashboard</a>
		<div class="brand">STACKS <span>PLAYER PROFILE</span></div>
	</header>

	{#if loading}
		<section class="state-card">Loading season performance…</section>
	{:else if error}
		<section class="state-card">
			<h1>Player performance unavailable</h1>
			<p>{error}</p>
			<a class="back-button" href={`/${venueId}`}>Return to dashboard</a>
		</section>
	{:else if profile}
		<section class="profile-heading">
			<div>
				<div class="eyebrow">REDTOOTH PLAYER · {season ?? 'CURRENT SEASON'}</div>
				<h1>{profile.name}</h1>
				<div class="membership">Membership ID {membershipId}</div>
			</div>
			<a class="back-button" href={`/${venueId}`}>Back to standings</a>
		</section>

		<section class="stat-grid" aria-label="Season summary">
			<article class="stat-card"><span>WEEKS SCORED</span><strong>{profile.weeksPlayed}</strong></article>
			<article class="stat-card"><span>TOTAL POINTS</span><strong>{profile.totalPoints}</strong></article>
			<article class="stat-card"><span>BEST WEEK</span><strong>{profile.bestWeekPoints}</strong></article>
			<article class="stat-card"><span>BEST WEEK NUMBER</span><strong>{profile.bestWeekNumber ? `#${profile.bestWeekNumber}` : '—'}</strong></article>
			<article class="stat-card"><span>LEAGUE POSITION</span><strong>{profile.leaguePosition ? `#${profile.leaguePosition}` : '—'}</strong></article>
			<article class="stat-card skill-card"><span>STACKS SKILL RATING</span><strong>{profile.skillRating ? Math.round(profile.skillRating.rating) : '—'}</strong><small>{profile.skillRating ? `${profile.skillRating.games} tournaments${profile.skillRating.provisional ? ' · provisional' : ''}` : (profile.skillImportStatus ?? 'No imported results')}</small><button class="skill-import-button" onclick={importSkillRating} disabled={importingSkill}>{importingSkill ? 'Importing history…' : profile.skillRating ? 'Refresh imported history' : 'Import Redtooth history'}</button>{#if skillImportMessage}<small class="skill-import-message" role="status">{skillImportMessage}</small>{/if}</article>
		</section>

		<section class="results-card">
			<div class="section-heading">
				<div><div class="eyebrow">INFERRED FROM REDTOOTH POINTS</div><h2>Tournament finishes</h2></div>
				<div class="result-count">{historicalResults.length} recorded {historicalResults.length === 1 ? 'tournament' : 'tournaments'}</div>
			</div>
			{#if historicalResults.length}
				<div class="results-table-wrap">
					<table>
						<thead><tr><th>SEASON</th><th>WEEK</th><th>POINTS</th><th>INFERRED FINISH</th></tr></thead>
						<tbody>
							{#each historicalResults as result (result.eventId)}
								<tr>
									<td>Year {result.yearId} · Season {result.season}</td>
									<td>Week {result.weekNumber}</td>
									<td>{result.points}</td>
									<td>#{result.position}{result.tied ? ' (joint)' : ''}</td>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
			{:else}
				<p class="empty-state">No scored weeks were returned for this player.</p>
			{/if}
		</section>

		<section class="results-card">
			<div class="section-heading">
				<div><div class="eyebrow">SEASON HISTORY</div><h2>Weekly league points</h2></div>
				<div class="result-count">{scoredWeeks.length} scoring {scoredWeeks.length === 1 ? 'week' : 'weeks'}</div>
			</div>
			{#if weeks.length}
				<div class="results-table-wrap">
					<table>
						<thead><tr><th>WEEK</th><th>POINTS</th><th>PERFORMANCE</th></tr></thead>
						<tbody>
							{#each weeks as week}
								<tr>
									<td>Week {week.weekNumber}</td>
									<td>{week.points}</td>
									<td><div class="performance-track"><span style={`width:${Math.max(0, (week.points / maxPoints) * 100)}%`}></span></div></td>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
			{:else}
				<p class="empty-state">No weekly graph data was returned for this player in the current season.</p>
			{/if}
		</section>
	{/if}
</main>

<style>
	:global(*) { box-sizing:border-box; }
	:global(html),:global(body) { margin:0; min-height:100%; background:#171719; color:#F1EEE9; font-family:Inter,ui-sans-serif,system-ui,sans-serif; }
	:global(body) { -webkit-font-smoothing:antialiased; }
	.player-page { width:min(1120px,calc(100% - 40px)); margin:0 auto; padding:28px 0 56px; }
	.player-header { display:flex; justify-content:space-between; align-items:center; gap:16px; padding-bottom:28px; border-bottom:1px solid #38363b; }
	.back-link { color:#AAA5A0; text-decoration:none; font-size:12px; }
	.back-link:hover { color:#F1EEE9; }
	.brand { color:#F1EEE9; font-family:'League Spartan',Inter,sans-serif; font-size:19px; font-weight:800; letter-spacing:.12em; }
	.brand span { margin-left:8px; color:#AAA5A0; font-family:Inter,ui-sans-serif,system-ui,sans-serif; font-size:9px; font-weight:600; letter-spacing:.13em; }
	.profile-heading { display:flex; justify-content:space-between; align-items:flex-end; gap:20px; padding:32px 0 22px; }
	.eyebrow { color:#AAA5A0; font-size:10px; font-weight:750; letter-spacing:.13em; }
	h1 { margin:8px 0 4px; font-size:clamp(28px,4vw,42px); font-weight:650; letter-spacing:-.04em; }
	.membership { color:#858087; font-size:11px; }
	.back-button { display:inline-flex; align-items:center; justify-content:center; min-height:38px; padding:0 13px; border:1px solid #514047; border-radius:6px; background:#302629; color:#E0B1A6; font-size:11px; text-decoration:none; }
	.back-button:hover { border-color:#765149; background:#392d30; }
	.stat-grid { display:grid; grid-template-columns:repeat(6,minmax(0,1fr)); gap:10px; }
	.stat-card,.results-card,.state-card { border:1px solid #38363b; border-radius:9px; background:#222225; }
	.stat-card { display:flex; flex-direction:column; gap:12px; padding:16px; }
	.stat-card span { color:#858087; font-size:9px; font-weight:750; letter-spacing:.1em; }
	.stat-card strong { color:#F1EEE9; font-size:26px; font-weight:650; font-variant-numeric:tabular-nums; }
	.stat-card small { color:#858087; font-size:10px; }
	.skill-import-button { align-self:flex-start; min-height:30px; padding:0 9px; border:1px solid #65443f; border-radius:5px; background:#302629; color:#E0B1A6; font-family:inherit; font-size:10px; font-weight:600; cursor:pointer; }
	.skill-import-button:disabled { opacity:.55; cursor:wait; }
	.skill-import-message { line-height:1.4; }
	.results-card { margin-top:16px; padding:20px; }
	.section-heading { display:flex; align-items:flex-end; justify-content:space-between; gap:16px; padding-bottom:15px; }
	h2 { margin:5px 0 0; font-size:19px; font-weight:600; }
	.result-count { color:#858087; font-size:10px; }
	.results-table-wrap { overflow:auto; border-top:1px solid #38363b; }
	table { width:100%; border-collapse:collapse; text-align:left; }
	th { padding:11px 10px; color:#858087; font-size:9px; font-weight:750; letter-spacing:.1em; }
	td { padding:13px 10px; border-top:1px solid #343237; color:#AAA5A0; font-size:12px; font-variant-numeric:tabular-nums; }
	td:first-child,td:nth-child(3) { color:#F1EEE9; font-weight:600; }
	.performance-track { width:min(240px,100%); height:6px; overflow:hidden; border-radius:10px; background:#39363b; }
	.performance-track span { display:block; height:100%; border-radius:10px; background:#98483D; }
	.not-placed { color:#706D70; font-size:10px; }
	.empty-state,.state-card { color:#AAA5A0; font-size:13px; line-height:1.5; }
	.empty-state { padding:12px 0; }
	.state-card { margin-top:36px; padding:24px; }
	.state-card h1 { font-size:24px; }
	.state-card p { margin:8px 0 18px; }
	@media(max-width:760px) { .stat-grid { grid-template-columns:repeat(2,minmax(0,1fr)); } .profile-heading { align-items:flex-start; flex-direction:column; } .results-card { padding:15px; } th,td { padding:11px 7px; } }
	@media(max-width:420px) { .player-page { width:calc(100% - 24px); padding-top:18px; } .brand { font-size:15px; } .brand span { font-size:8px; } .stat-card { padding:12px; } .stat-card strong { font-size:22px; } }
</style>
