// 🎧 Jahrgangs-DJ – Musik-Zeitstrahl
// Ein Song läuft über die Spotify-App auf dem Handy, der Titel bleibt geheim. Wer dran ist, sortiert ihn nach dem
// Erscheinungsjahr in die eigene Zeitleiste ein. Richtig = Karte bleibt. Titel + Interpret erraten = 🪙 Münze.
// Münzen: Einspruch (Song woanders einsortieren und Karte klauen), Song tauschen (1), Karte kaufen (3).
// Wer zuerst die Ziel-Anzahl Karten hat, gewinnt.
//
// Spotify: Die App steuert per Web API (Login mit PKCE, ohne Server) die Spotify-App auf dem Handy.
// Braucht Spotify Premium und eine einmalig angelegte Spotify-Entwickler-App (Client ID).

const DJ_SCOPES = "user-modify-playback-state user-read-playback-state";
const DJ_CLIENT_ID = ""; // optional fest eintragen – sonst wird die Client ID im Spiel eingegeben

// ---------- Spotify ----------
const DJSpot = {
  clientId() { return store.get("djClientId", "") || DJ_CLIENT_ID; },
  redirect() { return location.origin + location.pathname; },
  token() { return store.get("djToken", null); },
  connected() { return !!(this.clientId() && this.token()); },
  disconnect() { store.set("djToken", null); },

  async login() {
    const rnd = crypto.getRandomValues(new Uint8Array(48));
    const verifier = btoa(String.fromCharCode(...rnd)).replace(/[^a-zA-Z0-9]/g, "").slice(0, 64);
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    const challenge = btoa(String.fromCharCode(...new Uint8Array(hash))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    store.set("djVerifier", verifier);
    const q = new URLSearchParams({
      client_id: this.clientId(), response_type: "code", redirect_uri: this.redirect(),
      code_challenge_method: "S256", code_challenge: challenge, scope: DJ_SCOPES, state: "jahrgangsdj",
    });
    location.href = "https://accounts.spotify.com/authorize?" + q;
  },

  async tokenRequest(params) {
    const r = await fetch("https://accounts.spotify.com/api/token", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: this.clientId(), ...params }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.access_token) throw new Error(d.error_description || d.error || "Login fehlgeschlagen");
    const old = this.token() || {};
    const t = { access: d.access_token, refresh: d.refresh_token || old.refresh, exp: Date.now() + (d.expires_in || 3600) * 1000 };
    store.set("djToken", t);
    return t;
  },

  // Nach dem Login kommt Spotify mit ?code=… zurück
  async handleRedirect() {
    const q = new URLSearchParams(location.search);
    if (q.get("state") !== "jahrgangsdj") return null;
    history.replaceState(null, "", location.pathname);
    if (q.get("error")) return "Spotify-Login abgebrochen.";
    try {
      await this.tokenRequest({ grant_type: "authorization_code", code: q.get("code"), redirect_uri: this.redirect(), code_verifier: store.get("djVerifier", "") });
      return "ok";
    } catch (e) { return "Login hat nicht geklappt: " + e.message; }
  },

  async access() {
    let t = this.token();
    if (!t) throw new Error("login");
    if (Date.now() > t.exp - 60000) {
      try { t = await this.tokenRequest({ grant_type: "refresh_token", refresh_token: t.refresh }); }
      catch { this.disconnect(); throw new Error("login"); }
    }
    return t.access;
  },

  async api(method, path, body, retry = true) {
    const r = await fetch("https://api.spotify.com/v1" + path, {
      method, headers: { Authorization: "Bearer " + (await this.access()), "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (r.status === 401 && retry) { const t = this.token(); if (t) { t.exp = 0; store.set("djToken", t); } return this.api(method, path, body, false); }
    const data = r.status === 204 ? null : await r.json().catch(() => null);
    return { status: r.status, ok: r.ok, data };
  },

  // Song über die Suche finden (Ergebnis wird gemerkt)
  async find(song) {
    const [artist, title] = song;
    const key = artist + "|" + title;
    const cache = store.get("djCache", {});
    if (cache[key]) return cache[key];
    const clean = (s) => s.replace(/["()]/g, " ").replace(/\s+/g, " ").trim();
    const norm = (s) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]/g, "");
    let items = [];
    for (const q of [`track:${clean(title)} artist:${clean(artist.split(/ & | feat\.? /)[0])}`, `${clean(title)} ${clean(artist)}`]) {
      const r = await this.api("GET", `/search?type=track&limit=10&q=${encodeURIComponent(q)}`);
      if (r.status === 429) throw new Error("busy");
      items = (r.data && r.data.tracks && r.data.tracks.items) || [];
      if (items.length) break;
    }
    if (!items.length) return null;
    const a = norm(artist.split(/ & /)[0]), t = norm(title).slice(0, 12);
    const score = (it) => (it.artists.some((x) => norm(x.name).includes(a) || a.includes(norm(x.name))) ? 2 : 0) + (norm(it.name).startsWith(t) ? 1 : 0);
    const best = items.slice().sort((x, y) => score(y) - score(x))[0];
    const img = best.album && best.album.images && best.album.images.length ? best.album.images[Math.min(1, best.album.images.length - 1)].url : "";
    const res = { uri: best.uri, img, artists: best.artists.map((x) => x.name) };
    cache[key] = res;
    store.set("djCache", cache);
    return res;
  },

  async play(uri) {
    const dev = await this.api("GET", "/me/player/devices");
    const list = (dev.data && dev.data.devices) || [];
    const d = list.find((x) => x.is_active) || list.find((x) => x.type === "Smartphone") || list[0];
    if (!d) return "nodevice";
    const r = await this.api("PUT", `/me/player/play?device_id=${encodeURIComponent(d.id)}`, { uris: [uri], position_ms: 0 });
    if (r.ok) return "ok";
    if (r.status === 404) return "nodevice";
    if (r.status === 403) return "premium";
    return "error";
  },
  async pause() { try { await this.api("PUT", "/me/player/pause"); } catch {} },
  async resume() { try { await this.api("PUT", "/me/player/play"); } catch {} },
};

// ---------- Spiel ----------
const DJ = {
  settings: Object.assign({ pack: "alles", goal: 10 }, store.get("djSettings", {})),
  players: [], deck: [], turn: 0, cur: null, phase: "listen", gap: null, challenger: null, cgap: null, result: null, playing: false, msg: "",
  save() { store.set("djSettings", this.settings); },
  songsOf(id) {
    const p = DJ_PACKS.find((x) => x.id === id) || DJ_PACKS[0];
    if (!p.all) return p.songs;
    const seen = new Set(), out = [];
    for (const s of DJ_PACKS.flatMap((x) => x.songs)) { const k = s[0] + "|" + s[1]; if (!seen.has(k)) { seen.add(k); out.push(s); } }
    return out;
  },
  // Jeder Song kommt erst wieder, wenn alle anderen Songs des Pakets dran waren (auch über mehrere Spiele hinweg).
  // Gemerkt wird pro Song, wann er zuletzt lief (laufende Nummer).
  songKey: (s) => s[0] + "|" + s[1],
  buildDeck() {
    const played = store.get("djPlayed", {});
    const songs = shuffle(this.songsOf(this.settings.pack));
    // pop() nimmt von hinten: nie gespielte Songs ganz hinten, kürzlich gespielte ganz vorne
    this.deck = songs.sort((a, b) => (played[this.songKey(b)] || 0) - (played[this.songKey(a)] || 0));
  },
  remember(song) {
    const played = store.get("djPlayed", {});
    const n = store.get("djPlayCount", 0) + 1;
    played[this.songKey(song)] = n;
    store.set("djPlayCount", n); store.set("djPlayed", played);
  },
  draw() { if (!this.deck.length) this.buildDeck(); const s = this.deck.pop(); this.remember(s); return s; },
  me() { return this.players[this.turn]; },
  sorted(p) { return p.cards.slice().sort((a, b) => a[2] - b[2]); },
  fits(p, gap, year) {
    const c = this.sorted(p);
    return (gap === 0 || c[gap - 1][2] <= year) && (gap === c.length || year <= c[gap][2]);
  },
  gapLabel(p, gap) {
    const c = this.sorted(p);
    if (!c.length) return "irgendwo";
    if (gap === 0) return `vor ${c[0][2]}`;
    if (gap === c.length) return `nach ${c[c.length - 1][2]}`;
    return `zwischen ${c[gap - 1][2]} und ${c[gap][2]}`;
  },
};

// ---------- Raten: Titel & Interpret (fehlertolerant) ----------
const DJ_STOP = new Set(["the", "a", "an", "der", "die", "das", "den", "dem", "ein", "eine", "and", "und", "of", "la", "le", "el", "de", "il", "lo", "les", "los", "feat", "ft"]);
const djNorm = (s) => (s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/ß/g, "ss")
  .replace(/[&+]/g, " und ").replace(/['’`´]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
const djLev = (a, b) => {
  if (a === b) return 0;
  const m = a.length, n = b.length; if (!m || !n) return m || n;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
};
// Ein Wort gilt als getroffen, wenn es fast gleich geschrieben ist (Tippfehler erlaubt)
const djTokOk = (g, t) => {
  const tol = t.length <= 3 ? 0 : t.length <= 5 ? 1 : t.length <= 8 ? 2 : 3;
  if (djLev(g, t) <= tol) return true;
  return t.length >= 5 && g.length >= 4 && (t.startsWith(g) || g.startsWith(t)); // abgekürzt/verlängert
};
const djTokens = (s) => { const all = djNorm(s).split(" ").filter(Boolean); const k = all.filter((w) => !DJ_STOP.has(w)); return k.length ? k : all; };
// Passt die Eingabe zu einem Ziel? Ein fehlendes Wort ist ok (die getroffenen Wörter brauchen zusammen mind. 4 Buchstaben).
const djFits = (guess, target) => {
  const g = djTokens(guess), t = djTokens(target);
  if (!g.length || !t.length) return false;
  const a = g.join(""), b = t.join("");
  if (djLev(a, b) <= Math.max(1, Math.floor(b.length * 0.25))) return true;
  const hits = t.filter((w) => g.some((x) => djTokOk(x, w)));
  return hits.length >= Math.max(1, t.length - 1) && hits.join("").length >= 4;
};
// Titel: auch ohne Klammerteil oder nur der Klammerteil zählt ("Remmidemmi" reicht)
const djTitleOk = (guess, title) => {
  const parts = [title, title.replace(/\([^)]*\)/g, " "), ...(title.match(/\(([^)]*)\)/g) || []).map((x) => x.slice(1, -1)), ...title.split(/ [-–:] /)];
  return parts.some((p) => p.trim() && djFits(guess, p));
};
// Interpret: ein Name von mehreren reicht (Band oder eine beteiligte Person)
const djArtistOk = (guess, artist, extra = []) => {
  const names = [artist, ...artist.split(/,| & | x | feat\.? | ft\.? | and | und | with /i), ...extra].map((n) => n.trim()).filter(Boolean);
  return names.some((n) => djFits(guess, n));
};

const decade = (y) => (y < 1970 ? "d60" : y < 1980 ? "d70" : y < 1990 ? "d80" : y < 2000 ? "d90" : y < 2010 ? "d00" : y < 2020 ? "d10" : "d20");
const djCard = (s, extra = "") => `<div class="dj-card ${decade(s[2])} ${extra}"><b>${s[2]}</b><small>${esc(s[0])}</small><i>${esc(s[1])}</i></div>`;
const coins = (n) => `<span class="dj-coins">${"🪙".repeat(n) || "–"}</span>`;

// ---------- Startbildschirm ----------
App.screens.djSetup = (note) => {
  const S = DJ.settings;
  let showHelp = !DJSpot.clientId();
  const draw = () => {
    const n = App.players.length;
    const ok = DJSpot.connected();
    const songs = DJ.songsOf(S.pack).length;
    App.render(`
      ${topbar("🎧 Jahrgangs-DJ")}
      <main class="wrap with-bottom">
        <p class="lead">Ein Song läuft – aber keiner sieht den Titel! 🤫 Wer dran ist, sortiert ihn nach dem <b>Erscheinungsjahr</b> in die eigene Zeitleiste. Wer zuerst ${S.goal} Karten hat, gewinnt. 🏆</p>
        ${note ? `<div class="notice">${esc(note)}</div>` : ""}
        <h3 class="section">🟢 Spotify</h3>
        ${ok ? `<div class="dj-spot ok"><span>✅ Mit Spotify verbunden</span><button class="link" id="disc">Trennen</button></div>
          <p class="muted small">Tipp: Öffne vor dem Start einmal die Spotify-App auf diesem Handy, damit sie bereit ist. Die Musik läuft dann über Spotify, du bleibst hier.</p>`
        : DJSpot.clientId() ? `<button class="btn btn-primary wide dj-green" id="login">🟢 Mit Spotify verbinden</button>
          <p class="muted small">Braucht Spotify Premium. <button class="link" id="help">Client ID ändern</button></p>`
        : `<div class="notice soft">Einmalig einrichten (ca. 5 Minuten) – danach einfach verbinden.</div>`}
        ${showHelp ? `
          <div class="dj-help">
            <ol>
              <li>Öffne <a href="https://developer.spotify.com/dashboard" target="_blank" rel="noopener">developer.spotify.com/dashboard</a> und melde dich mit deinem Spotify-Konto (Premium) an.</li>
              <li>Tippe auf <b>Create app</b>. Name: <b>Konfetti</b>, Beschreibung: egal.</li>
              <li>Bei <b>Redirect URIs</b> genau diese Adresse eintragen und auf <b>Add</b> tippen:
                <div class="dj-copy"><code id="redir">${esc(DJSpot.redirect())}</code><button class="btn btn-small btn-ghost" id="copy">Kopieren</button></div></li>
              <li>Bei <b>Which API/SDKs</b> den Haken bei <b>Web API</b> setzen, Bedingungen akzeptieren, <b>Save</b>.</li>
              <li>In der neuen App die <b>Client ID</b> kopieren und hier einfügen:</li>
            </ol>
            <form class="add-row" id="cidForm"><input id="cid" placeholder="Client ID" value="${esc(DJSpot.clientId())}" autocomplete="off" autocapitalize="off" spellcheck="false"><button class="btn btn-primary btn-small">Speichern</button></form>
            <p class="muted small">Weitere Spotify-Konten, die selbst DJ sein wollen (max. 5), trägst du dort unter <b>User Management</b> ein.</p>
          </div>` : ""}
        ${n < 2 ? `<div class="notice">👥 Ihr braucht mindestens 2 Spieler:innen.<button class="btn btn-small btn-primary" data-go="players">Hinzufügen</button></div>` : `
          <div class="ava-row">${App.players.map((p) => `<span class="ava-chip">${App.avatar(p)} ${esc(p)}</span>`).join("")}</div>`}
        <h3 class="section">💿 Song-Paket</h3>
        <div class="dj-packs">${DJ_PACKS.map((p) => `<button class="dj-pack ${p.id === S.pack ? "on" : ""}" data-pack="${p.id}"><span>${p.emoji}</span><b>${p.name}</b><small>${p.sub}</small></button>`).join("")}</div>
        <p class="muted small">${songs} Songs im Paket.</p>
        <h3 class="section">🏆 Karten zum Sieg</h3>
        <div class="chips">${chipRow([5, 10, 15].map((g) => ({ id: g, name: `🃏 ${g}` })), (it) => it.id === S.goal, "data-goal")}</div>
        <details class="dj-rules"><summary>📖 Regeln</summary>
          <ul>
            <li>Alle starten mit einer aufgedeckten Song-Karte und 2 🪙.</li>
            <li>Wer dran ist, hört den Song und tippt die passende Lücke in der eigenen Zeitleiste an. Gleiches Jahr wie ein Nachbar zählt als richtig.</li>
            <li>Nach dem Einsortieren tippt die Person <b>Titel und Interpret</b> ein. Beides richtig = +1 🪙 (höchstens 5). Tippfehler und ein fehlendes Wort sind ok, beim Interpreten reicht ein Name.</li>
            <li>🔔 Wer es nicht weiß, gibt ab: Dann darf raten, wer zuerst auf den eigenen Namen tippt.</li>
            <li>🙋 <b>Einspruch</b> (1 🪙): Jemand anderes glaubt, die Lücke ist falsch, und wählt eine andere. Liegt die Person richtig, bekommt sie die Karte.</li>
            <li>⏭️ <b>Song tauschen</b> kostet 1 🪙, 🛒 <b>Karte kaufen</b> (Song wird direkt richtig eingelegt) kostet 3 🪙.</li>
          </ul>
        </details>
      </main>
      <div class="bottom-bar"><button class="btn btn-primary wide" id="start" ${n < 2 || !ok ? "disabled" : ""}>${ok ? "Spiel starten 🎧" : "Erst mit Spotify verbinden"}</button></div>`, { anim: false });
    App.on("[data-pack]", "click", (e, el) => { S.pack = el.dataset.pack; DJ.save(); draw(); });
    App.on("[data-goal]", "click", (e, el) => { S.goal = +el.dataset.goal; DJ.save(); draw(); });
    const h = $("#help"); if (h) h.onclick = () => { showHelp = true; draw(); };
    const l = $("#login"); if (l) l.onclick = () => DJSpot.login();
    const d = $("#disc"); if (d) d.onclick = () => { DJSpot.disconnect(); draw(); };
    const c = $("#copy"); if (c) c.onclick = () => { try { navigator.clipboard.writeText(DJSpot.redirect()); c.textContent = "Kopiert ✓"; } catch {} };
    const f = $("#cidForm");
    if (f) f.onsubmit = (e) => {
      e.preventDefault();
      const v = $("#cid").value.trim();
      if (!/^[a-f0-9]{32}$/i.test(v)) { $("#cid").classList.add("bad"); return; }
      store.set("djClientId", v); DJSpot.disconnect(); showHelp = false; draw();
    };
    $("#start").onclick = () => {
      DJ.buildDeck();
      DJ.players = shuffle(App.players).map((name) => ({ name, cards: [DJ.draw()], coins: 2 }));
      DJ.turn = 0;
      App.show("djPlay");
    };
  };
  draw();
};

// ---------- Spielzug ----------
App.screens.djPlay = () => {
  App.keepAwake();
  let alive = true;
  App.onLeave(() => { alive = false; DJSpot.pause(); });
  const reset = () => Object.assign(DJ, { phase: "listen", gap: null, challenger: null, cgap: null, result: null, playing: false, started: false, msg: "", track: null, cur: null });

  // Nächsten Song laden (nicht gefundene werden übersprungen)
  const loadSong = async () => {
    for (let tries = 0; tries < 6; tries++) {
      const s = DJ.draw();
      try {
        const t = await DJSpot.find(s);
        if (t) { DJ.cur = s; DJ.track = t; return true; }
      } catch (e) {
        if (e.message === "login") { App.show("djSetup", "Spotify-Verbindung abgelaufen – bitte neu verbinden."); return false; }
      }
    }
    DJ.msg = "Songs konnten nicht geladen werden. Internet ok?"; return false;
  };
  const play = async () => {
    if (!DJ.track) return;
    DJ.msg = "";
    const r = await DJSpot.play(DJ.track.uri).catch(() => "error");
    if (!alive) return;
    if (r === "ok") { DJ.playing = true; DJ.started = true; DJ.msg = ""; }
    else if (r === "nodevice") DJ.msg = "nodevice";
    else if (r === "premium") DJ.msg = "Spotify sagt: Dafür braucht es Premium. 😕";
    else DJ.msg = "Song konnte nicht starten – nochmal versuchen.";
    draw();
  };
  const newTurn = async () => {
    reset(); DJ.phase = "loading"; draw();
    if (await loadSong() && alive) { DJ.phase = "listen"; draw(); play(); }
    else if (alive) { DJ.phase = "listen"; draw(); }
  };

  const timeline = (p, { pickable = false, chosen = null, blocked = null, reveal = null } = {}) => {
    const c = DJ.sorted(p);
    const slot = (g) => {
      if (!pickable) return "";
      const cls = g === chosen ? "on" : g === blocked ? "blocked" : "";
      return `<button class="dj-gap ${cls}" data-gap="${g}" ${g === blocked ? "disabled" : ""}>${g === chosen ? "🎵" : g === blocked ? "🔒" : "＋"}</button>`;
    };
    let h = slot(0);
    c.forEach((s, i) => { h += djCard(s, reveal && reveal.song === s ? "new" : "") + slot(i + 1); });
    return `<div class="dj-line" id="dj-line">${h}</div>`;
  };

  const draw = () => {
    const me = DJ.me();
    const others = DJ.players.filter((p) => p !== me);
    let center = "", actions = "";
    if (DJ.phase === "loading") {
      center = `<div class="dj-vinyl spin"></div><p class="muted">Song wird gemischt …</p>`;
    } else if (DJ.phase === "listen" || DJ.phase === "challenge") {
      const chal = DJ.phase === "challenge";
      center = `
        <div class="dj-vinyl ${DJ.playing ? "spin" : ""}"><span>🎧</span></div>
        <div class="dj-ctrl">
          <button class="btn btn-small btn-ghost" id="replay">⏮️ Von vorn</button>
          <button class="btn btn-small btn-ghost" id="pp">${DJ.playing ? "⏸️ Pause" : "▶️ Abspielen"}</button>
        </div>
        ${DJ.msg === "nodevice" ? `<div class="notice">📱 Spotify ist nicht bereit. Öffne kurz die Spotify-App, starte irgendeinen Song und komm zurück.
          <a class="btn btn-small btn-primary" href="spotify:">Spotify öffnen</a><button class="btn btn-small btn-ghost" id="retry">Nochmal</button></div>`
          : DJ.msg ? `<div class="notice">${esc(DJ.msg)}</div>` : ""}`;
      if (!chal) {
        actions = `
          <p class="dj-ask">${DJ.gap === null ? `👆 ${esc(me.name)}: Wo gehört der Song hin?` : `🎵 ${esc(DJ.gapLabel(me, DJ.gap))}`}</p>
          ${timeline(me, { pickable: true, chosen: DJ.gap })}
          ${DJ.challenger !== null ? "" : `<div class="dj-row">
            ${me.coins >= 1 ? `<button class="chip" id="swap">⏭️ Song tauschen (1 🪙)</button>` : ""}
            ${me.coins >= 3 ? `<button class="chip" id="buy">🛒 Karte kaufen (3 🪙)</button>` : ""}
          </div>`}
          <div class="dj-row two">
            <button class="btn btn-ghost" id="objection" ${DJ.gap === null || !others.some((p) => p.coins > 0) ? "disabled" : ""}>🙋 Einspruch</button>
            <button class="btn btn-primary" id="toGuess" ${DJ.gap === null ? "disabled" : ""}>🗣️ Weiter zum Raten</button>
          </div>`;
      } else if (DJ.challenger === null) {
        actions = `<p class="dj-ask">🙋 Wer legt Einspruch ein? (kostet 1 🪙)</p>
          <div class="chips center">${DJ.players.map((p, i) => (p !== me && p.coins > 0 ? `<button class="chip" data-ch="${i}">${App.avatar(p.name)} ${esc(p.name)} ${coins(p.coins)}</button>` : "")).join("")}</div>
          <button class="link" id="cancel">Abbrechen</button>`;
      } else {
        const ch = DJ.players[DJ.challenger];
        actions = `<p class="dj-ask">🙋 ${esc(ch.name)}: Welche Lücke ist richtig?</p>
          ${timeline(me, { pickable: true, chosen: DJ.cgap, blocked: DJ.gap })}
          <div class="dj-row two"><button class="btn btn-ghost" id="cancel">Abbrechen</button>
          <button class="btn btn-primary" id="toGuess" ${DJ.cgap === null ? "disabled" : ""}>🗣️ Weiter zum Raten</button></div>`;
      }
    } else if (DJ.phase === "guess") {
      const gp = DJ.players[DJ.guesser];
      center = `<div class="dj-vinyl small ${DJ.playing ? "spin" : ""}"><span>🎧</span></div>
        <div class="dj-ctrl"><button class="btn btn-small btn-ghost" id="replay">⏮️ Von vorn</button><button class="btn btn-small btn-ghost" id="pp">${DJ.playing ? "⏸️ Pause" : "▶️ Abspielen"}</button></div>`;
      actions = `
        <p class="dj-ask">${App.avatar(gp.name)} ${esc(gp.name)}: Wie heißt der Song? 🪙 für Titel + Interpret</p>
        <form class="dj-guess" id="guessForm" autocomplete="off">
          <label>🎵 Titel<input id="gTitle" value="${esc(DJ.gTitle || "")}" placeholder="z. B. Atemlos" autocapitalize="off" spellcheck="false"></label>
          <label>🎤 Interpret<input id="gArtist" value="${esc(DJ.gArtist || "")}" placeholder="Band oder ein Name reicht" autocapitalize="off" spellcheck="false"></label>
          <button class="btn btn-primary wide" id="check">✅ Prüfen & auflösen</button>
        </form>
        <p class="muted small center">Tippfehler und ein fehlendes Wort sind ok.</p>
        ${DJ.guesser === DJ.turn ? `<button class="btn btn-ghost wide" id="giveUp">🙅 Weiß ich nicht – an die anderen</button>`
          : `<button class="btn btn-ghost wide" id="noOne">🤷 Doch nicht – auflösen</button>`}`;
    } else if (DJ.phase === "buzz") {
      center = `<div class="dj-vinyl small ${DJ.playing ? "spin" : ""}"><span>🔔</span></div>`;
      actions = `
        <p class="dj-ask">🔔 Wer weiß Titel und Interpret?<br><span class="muted">Wer zuerst auf den eigenen Namen tippt, darf raten!</span></p>
        <div class="dj-buzz">${DJ.players.map((p, i) => (i !== DJ.turn ? `<button class="dj-buzzer" data-buzz="${i}">${App.avatar(p.name, "big")}<b>${esc(p.name)}</b>${coins(p.coins)}</button>` : "")).join("")}</div>
        <button class="btn btn-ghost wide" id="noOne">🤷 Keiner weiß es – auflösen</button>`;
    } else if (DJ.phase === "reveal") {
      const R = DJ.result, s = DJ.cur;
      center = `
        <div class="dj-reveal ${decade(s[2])}">
          ${DJ.track && DJ.track.img ? `<img src="${esc(DJ.track.img)}" alt="">` : `<div class="dj-vinyl"></div>`}
          <div><b class="dj-year">${s[2]}</b><span class="dj-title">${esc(s[1])}</span><span class="dj-artist">${esc(s[0])}</span></div>
        </div>
        <p class="dj-verdict ${R.cls}">${R.text}</p>`;
      const G = R.guess, gp = G ? DJ.players[G.who] : null;
      actions = `
        ${timeline(R.owner, { reveal: R.ownerGap !== null ? { gap: R.ownerGap, song: s, ok: true } : null })}
        ${G ? `<div class="dj-guessres ${G.coin ? "good" : ""}">
            <b>${App.avatar(gp.name)} ${esc(gp.name)} hat geraten:</b>
            <span>${G.titleOk ? "✅" : "❌"} Titel: ${esc(G.title || "–")}</span>
            <span>${G.artistOk ? "✅" : "❌"} Interpret: ${esc(G.artist || "–")}</span>
            <em>${G.coin ? (G.capped ? "Richtig! (Münz-Limit von 5 erreicht)" : "Richtig! +1 🪙") : G.titleOk || G.artistOk ? "Nur halb richtig – keine Münze" : "Leider daneben"}</em>
          </div>
          ${!G.coin ? `<button class="chip dj-bonus" id="override">👍 Zählt doch (Gruppe entscheidet): +1 🪙 für ${esc(gp.name)}</button>` : ""}` : `<p class="muted center small">Niemand hat geraten.</p>`}
        <button class="btn btn-primary wide" id="next">Weiter ➡️</button>`;
    }
    App.render(`
      <div class="dj">
        ${topbar("🎧 Jahrgangs-DJ", "djSetup")}
        <div class="dj-score">${DJ.players.map((p) => `<span class="${p === me ? "on" : ""}">${App.avatar(p.name)} <b>${p.cards.length}</b>/${DJ.settings.goal} ${coins(p.coins)}</span>`).join("")}</div>
        <div class="dj-turn">${App.avatar(me.name, "big")} <b>${esc(me.name)}</b> ist dran</div>
        <div class="dj-center">${center}</div>
        <div class="dj-actions">${actions}</div>
      </div>`, { anim: false });

    // Zeitleiste zur gewählten Stelle scrollen
    const line = $("#dj-line"), on = line && line.querySelector(".dj-gap.on, .dj-card.new");
    if (on) on.scrollIntoView({ inline: "center", block: "nearest" });

    const bind = (id, fn) => { const el = $("#" + id); if (el) el.onclick = fn; };
    bind("pp", async () => {
      if (DJ.playing) { DJ.playing = false; draw(); await DJSpot.pause(); }
      else if (!DJ.track) newTurn();
      else if (DJ.started) { DJ.playing = true; draw(); await DJSpot.resume(); }
      else play();
    });
    bind("replay", () => play());
    bind("retry", () => play());
    App.on("[data-gap]", "click", (e, el) => {
      const g = +el.dataset.gap;
      if (DJ.phase === "challenge") DJ.cgap = DJ.cgap === g ? null : g; else DJ.gap = DJ.gap === g ? null : g;
      draw();
    });
    bind("swap", () => { me.coins--; newTurn(); });
    bind("buy", () => {
      me.coins -= 3; DJSpot.pause();
      me.cards.push(DJ.cur);
      DJ.result = { owner: me, ownerGap: DJ.sorted(me).indexOf(DJ.cur), cls: "good", text: `🛒 Gekauft! Die Karte liegt jetzt in ${esc(me.name)}s Zeitleiste.`, bonus: false };
      DJ.phase = "reveal"; draw();
    });
    bind("objection", () => { DJ.phase = "challenge"; DJ.challenger = null; DJ.cgap = null; draw(); });
    App.on("[data-ch]", "click", (e, el) => { DJ.challenger = +el.dataset.ch; draw(); });
    bind("cancel", () => { DJ.phase = "listen"; DJ.challenger = null; DJ.cgap = null; draw(); });
    // Nach dem Einsortieren: erst raten (wer dran ist), dann auflösen
    bind("toGuess", () => { DJ.phase = "guess"; DJ.guesser = DJ.turn; DJ.gTitle = ""; DJ.gArtist = ""; draw(); setTimeout(() => { const i = $("#gTitle"); if (i) i.focus(); }, 50); });
    bind("giveUp", () => { DJ.phase = "buzz"; draw(); });
    App.on("[data-buzz]", "click", (e, el) => { DJ.guesser = +el.dataset.buzz; DJ.gTitle = ""; DJ.gArtist = ""; DJ.phase = "guess"; App.vibrate(60); App.beep(1200, 0.12); draw(); setTimeout(() => { const i = $("#gTitle"); if (i) i.focus(); }, 50); });
    bind("noOne", () => reveal(null));
    const gf = $("#guessForm");
    if (gf) {
      ["gTitle", "gArtist"].forEach((id) => { $("#" + id).oninput = (e) => { DJ[id] = e.target.value; }; });
      gf.onsubmit = (e) => {
        e.preventDefault();
        const t = $("#gTitle").value.trim(), a = $("#gArtist").value.trim();
        const titleOk = !!t && djTitleOk(t, DJ.cur[1]);
        const artistOk = !!a && djArtistOk(a, DJ.cur[0], (DJ.track && DJ.track.artists) || []);
        reveal({ who: DJ.guesser, title: t, artist: a, titleOk, artistOk });
      };
    }
    const reveal = (guess) => {
      const s = DJ.cur, y = s[2];
      const okMe = DJ.fits(me, DJ.gap, y);
      const ch = DJ.challenger !== null ? DJ.players[DJ.challenger] : null;
      let R;
      if (ch) ch.coins--;
      if (okMe) {
        me.cards.push(s);
        R = { owner: me, cls: "good", text: `✅ Richtig! ${esc(me.name)} behält die Karte.${ch ? ` ${esc(ch.name)}s Einspruch war daneben.` : ""}` };
      } else if (ch && DJ.fits(me, DJ.cgap, y)) {
        ch.cards.push(s);
        R = { owner: ch, cls: "steal", text: `🙋 Einspruch erfolgreich! ${esc(ch.name)} schnappt sich die Karte.` };
      } else {
        R = { owner: me, cls: "bad", text: `❌ Leider falsch – der Song war von ${y}. Die Karte fliegt raus.` };
      }
      R.ownerGap = R.cls === "bad" ? null : DJ.sorted(R.owner).indexOf(s);
      if (guess) {
        const gp = DJ.players[guess.who];
        guess.coin = guess.titleOk && guess.artistOk;
        if (guess.coin) { guess.capped = gp.coins >= 5; gp.coins = Math.min(5, gp.coins + 1); }
      }
      R.guess = guess;
      DJ.result = R; DJ.phase = "reveal";
      App.beep(R.cls === "bad" ? 220 : 880, 0.2); App.vibrate(R.cls === "bad" ? [80, 60, 80] : 40);
      if (R.cls !== "bad" || (guess && guess.coin)) App.confetti();
      draw();
    };
    bind("override", () => {
      const G = DJ.result.guess, gp = DJ.players[G.who];
      G.coin = true; G.titleOk = G.artistOk = true; G.capped = gp.coins >= 5; gp.coins = Math.min(5, gp.coins + 1);
      draw();
    });
    bind("next", () => {
      DJSpot.pause();
      const win = DJ.players.find((p) => p.cards.length >= DJ.settings.goal);
      if (win) return App.show("djEnd", win);
      DJ.turn = (DJ.turn + 1) % DJ.players.length;
      DJ.started = false;
      newTurn();
    });
  };
  newTurn();
};

// ---------- Ende ----------
App.screens.djEnd = (winner) => {
  App.confetti();
  const ranked = DJ.players.slice().sort((a, b) => b.cards.length - a.cards.length || b.coins - a.coins);
  App.render(`
    ${topbar("🎧 Jahrgangs-DJ")}
    <main class="wrap center with-bottom">
      <div class="dj-win">${App.avatar(winner.name, "big")}<h2>🏆 ${esc(winner.name)} ist Jahrgangs-DJ!</h2></div>
      ${ranked.map((p, i) => `<div class="dj-rank"><span>${["🥇", "🥈", "🥉"][i] || "🎵"} ${App.avatar(p.name)} ${esc(p.name)}</span><b>🃏 ${p.cards.length} · ${coins(p.coins)}</b></div>
        <div class="dj-line small">${DJ.sorted(p).map((s) => djCard(s)).join("")}</div>`).join("")}
    </main>
    <div class="bottom-bar"><button class="btn btn-primary wide" data-go="djSetup">Nochmal 🔁</button></div>`);
};

// Rückkehr vom Spotify-Login
DJ.boot = async () => {
  const r = await DJSpot.handleRedirect();
  if (r) App.show("djSetup", r === "ok" ? "✅ Mit Spotify verbunden – los geht's!" : r);
};
