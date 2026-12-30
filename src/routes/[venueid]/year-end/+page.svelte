<script>
	import { onMount } from 'svelte';
	let data = $state(null);
	let loading = $state(true);
	let error = $state('');
	let copied = $state('');
	async function load() {
		try {
			const response = await fetch('/api/redtooth?mode=year-end&year=2026', { cache: 'no-store' });
			const result = await response.json();
			if (!response.ok || !result.ok) throw new Error(result.error || 'Unable to load year-end player data.');
			data = result;
		} catch (e) { error = e instanceof Error ? e.message : 'Unable to load year-end player data.'; }
		finally { loading = false; }
	}
	async function copyList(key) {
		if (!data?.copy?.[key]) return;
		try {
			await navigator.clipboard.writeText(data.copy[key]);
			copied = key;
			setTimeout(() => { if (copied === key) copied = ''; }, 1800);
		} catch { error = 'Clipboard access was blocked. Select and copy the names manually.'; }
	}
	onMount(() => { void load(); });
</script>

<svelte:head><title>Year-end player poll · STACKS</title><meta name="robots" content="noindex,nofollow" /></svelte:head>
<main>
	<a class="back" href="/">← STACKS</a>
	<header><p class="eyebrow">STACKS / YEAR-END</p><h1>2026 player poll</h1><p class="muted">Venue-only player lists, ready to paste into Google Forms.</p></header>
	{#if loading}<p class="muted">Checking Redtooth season records across this venue…</p>
	{:else if error}<p class="error">{error}</p><button class="secondary" onclick={load}>Try again</button>
	{:else if data}
		<div class="stats"><div><strong>{data.counts.players}</strong><span>Players this year</span></div><div><strong>{data.counts.newcomers}</strong><span>Newcomers</span></div></div>
		<section class="panel">
			<div class="heading"><div><p class="eyebrow">BEST NEWCOMER</p><h2>Players first recorded in 2026</h2></div><button class="copy" onclick={() => copyList('newcomers')}>{copied === 'newcomers' ? 'Copied' : 'Copy list'}</button></div>
			<p class="muted">One name per line. Paste into the Google Forms multiple-choice or dropdown option editor.</p>
			{#if data.newcomers.length}<pre>{data.copy.newcomers}</pre>{:else}<p class="muted">No newcomers identified from the available Redtooth history.</p>{/if}
		</section>
		<section class="panel">
			<div class="heading"><div><p class="eyebrow">PLAYER OF THE YEAR POLL</p><h2>Everyone who played in 2026</h2></div><button class="copy" onclick={() => copyList('players')}>{copied === 'players' ? 'Copied' : 'Copy list'}</button></div>
			<p class="muted">Includes anyone with at least one recorded game in any 2026 season at this venue.</p>
			{#if data.players.length}<pre>{data.copy.players}</pre>{:else}<p class="muted">No players found for 2026.</p>{/if}
		</section>
		<p class="footnote">{data.definition}</p>
		<p class="footnote">Generated {new Date(data.fetchedAt).toLocaleString('en-GB')} · Venue {data.venueId}</p>
	{/if}
</main>
<style>
	:global(body){margin:0;background:#171719;color:#F1EEE9;font-family:Inter,ui-sans-serif,system-ui,sans-serif}
	main{max-width:900px;margin:0 auto;padding:clamp(20px,4vw,48px)}
	.back{color:#98483D;text-decoration:none;font-size:.9rem}
	.eyebrow{color:#98483D;font-size:.7rem;letter-spacing:.14em;font-weight:800;margin:28px 0 8px}
	h1{font-size:clamp(2rem,5vw,3rem);letter-spacing:-.05em;margin:8px 0}
	h2{font-size:1.2rem;margin:6px 0}
	.muted,.footnote{color:#AAA5A0;line-height:1.5}
	.stats{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin:28px 0}
	.stats>div,.panel{padding:20px;border:1px solid #444247;border-radius:12px;background:#222225}
	.stats strong,.stats span{display:block}.stats strong{font-size:2rem}.stats span{color:#AAA5A0;font-size:.8rem}
	.panel{margin:14px 0}.heading{display:flex;align-items:center;justify-content:space-between;gap:16px}.heading .eyebrow{margin:0}
	.copy,.secondary{border:1px solid #65504b;border-radius:8px;background:#343033;color:#F1EEE9;padding:10px 15px;font:inherit;cursor:pointer;white-space:nowrap}
	.copy:hover,.secondary:hover{background:#443936}
	pre{white-space:pre-wrap;overflow-wrap:anywhere;max-height:420px;overflow:auto;padding:14px;border-radius:8px;background:#19191b;color:#e4e0db;font: .9rem/1.7 ui-monospace,SFMono-Regular,monospace}
	.footnote{font-size:.75rem}.error{color:#efaaaa}
	@media(max-width:560px){.heading{align-items:flex-start;flex-direction:column}.stats>div,.panel{padding:15px}}
</style>