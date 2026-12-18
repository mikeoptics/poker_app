<script>
  import { goto } from '$app/navigation';
  let username = $state('');
  let password = $state('');
  let loading = $state(false);
  let error = $state('');
  async function login() {
    loading = true; error = '';
    try {
      const response = await fetch('/api/td/login', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, password })
      });
      const result = await response.json();
      if (!response.ok || !result.ok) throw new Error(result.error || 'Sign in failed.');
      password = '';
      goto('/' + result.venueId);
    } catch (e) {
      error = e instanceof Error ? e.message : 'Unable to sign in.';
    } finally { loading = false; }
  }
</script>
<svelte:head>
  <title>TD Login · Stacks</title>
  <meta name="description" content="Tournament Director sign in." />
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin="anonymous" />
  <link href="https://fonts.googleapis.com/css2?family=League+Spartan:wght@800&display=swap" rel="stylesheet" />
</svelte:head>
<main>
  <form onsubmit={(event) => { event.preventDefault(); void login(); }}>
    <div class="brand" aria-label="Stacks">STACKS</div>
    <h1>Tournament Director Login</h1>
    <p class="intro">Sign in with your existing Redtooth account. Stacks will select your venue automatically.</p>
    <label for="username">Redtooth username</label>
    <input id="username" bind:value={username} autocomplete="username" required />
    <label for="password">Password</label>
    <input id="password" type="password" bind:value={password} autocomplete="current-password" required />
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    <button type="submit" disabled={loading}>{loading ? 'Signing in…' : 'Sign in'}</button>
  </form>
</main>
<style>
  :global(*){box-sizing:border-box}:global(body){margin:0;min-height:100vh;background:#101214;color:#f4f4f1;font-family:Inter,ui-sans-serif,system-ui,sans-serif}
  main{min-height:100vh;display:grid;place-items:center;padding:24px;background:radial-gradient(circle at top,rgba(255,255,255,.06),transparent 32rem),#101214}
  form{width:min(460px,100%);padding:clamp(24px,5vw,44px);border:1px solid #343a40;border-radius:18px;background:#181b1f;box-shadow:0 24px 70px #0005}
  .brand{font-family:"League Spartan",ui-sans-serif,system-ui,sans-serif;color:#c4a36a;font-size:clamp(2.65rem,9vw,3.5rem);font-weight:800;letter-spacing:-.01em;line-height:.9;margin:0 0 22px;text-shadow:0 1px 0 rgba(255,231,184,.55),0 2px 0 rgba(91,68,38,.65),0 4px 7px rgba(0,0,0,.55)}h1{margin:8px 0 10px;font-size:clamp(1rem,2.8vw,1.15rem);font-weight:650;line-height:1.25;letter-spacing:-.02em}
  .intro{color:#aeb5bb;line-height:1.55;margin:0 0 26px}label{display:block;margin:16px 0 7px;color:#9aa1a8;font-size:.72rem;font-weight:800;letter-spacing:.1em;text-transform:uppercase}
  input{display:block;width:100%;padding:13px 14px;border:1px solid #4b535b;border-radius:9px;background:#101214;color:#fff;font:inherit;outline:none}input:focus{border-color:#c4a36a}
  button{width:100%;margin-top:20px;padding:13px 15px;border:0;border-radius:9px;background:#c4a36a;color:#111;font:inherit;font-weight:800;cursor:pointer}button:disabled{opacity:.6;cursor:wait}.error{color:#e18c8c;margin:14px 0 0}
</style>
