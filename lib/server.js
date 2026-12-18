const express = require('express');
const http = require('http');
const { WebSocketServer } = require('ws');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execSync, spawn } = require('child_process');
const fs = require('fs');
const SessionManager = require('./session/manager');
const { tokenAuth } = require('./auth/token-auth');
const CrabClient = require('./bridge/crab-client');
const licenseGate = require('./license/gate');
const BackendClient = require('./bridge/backend-client');
const LocalStore = require('./team/store');

// CloseCrab desktop binary name(s). Older builds: closecrab-unified.exe;
// current builds: closecrab.exe. We probe both so process control works.
const EXE_NAMES = ['closecrab.exe', 'closecrab-unified.exe'];

// Holds the cloudflared tunnel child process so it can be killed on exit.
let tunnelProcess = null;

async function startServer(config) {
  // ── License gate (fail-closed) ──────────────────────────────────────────
  // CloseCrab-Web exposes a full PTY + process-control API; it must not run
  // unless this machine holds an active CloseCrab license with remote enabled.
  let license = { ok: false, reason: 'DISABLED' };
  if (config.licenseEnabled) {
    license = await licenseGate.check({
      backendUrl: config.backendUrl,
      offlineGraceDays: config.offlineGraceDays,
      baseDir: config.baseDir,
    });
    if (!license.ok) {
      console.error(`\n  ✗ CloseCrab-Web blocked — ${license.reason}`);
      console.error(`    ${license.detail || ''}\n`);
      process.exitCode = 1;
      return;
    }
    console.log(`\n  ✓ License OK (${licenseGate.maskKey(license.key)} · ${license.edition} · ${license.source})`);
  } else {
    console.warn('\n  ⚠ License gate DISABLED (--no-license) — do not expose this to a network.');
  }

  // ── Auth posture ────────────────────────────────────────────────────────
  if (config.authDisabled) {
    console.warn('  ⚠ Token auth DISABLED (--no-auth) — anyone who can reach this port gets a shell.');
  }

  const app = express();
  app.use(express.json());

  if (config.token) {
    app.use('/api', tokenAuth(config.token));
  }

  if(process.env.CLOSECRAB_SHARED_ID)app.get('/',(req,res)=>res.sendFile(path.join(__dirname,'web/mobile.html')));
  app.get('/mobile',(req,res)=>res.sendFile(path.join(__dirname,'web/mobile.html')));
  app.get('/vendor/lucide.js',(req,res)=>res.sendFile(require.resolve('lucide/dist/umd/lucide.js')));
  app.get('/vendor/marked.js',(req,res)=>res.sendFile(path.join(path.dirname(require.resolve('marked')),'marked.umd.js')));
  app.get('/vendor/purify.js',(req,res)=>res.sendFile(path.join(path.dirname(require.resolve('dompurify')),'purify.min.js')));
  app.use(express.static(path.join(__dirname, 'web')));

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server });

  const sessionManager = new SessionManager({ baseDir: config.baseDir });
  let shared=null;
  let syncShared=null,createShared=null,studioRpc=null;
  if(process.env.CLOSECRAB_SHARED_ID){
    const waiting=new Map();
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      try{const response=JSON.parse(line),request=waiting.get(response.requestId);if(request){waiting.delete(response.requestId);clearTimeout(request.timer);response.ok?request.resolve(response.data):request.reject(new Error(response.data?.error||'Desktop session closed.'));}}catch{}
    });
    const requestDesktop=(operation,sessionId,payload)=>new Promise((resolve,reject)=>{
      const requestId=crypto.randomUUID();
      const longRequest=operation==='create'||operation.startsWith('studio.');
      const timer=setTimeout(()=>{waiting.delete(requestId);reject(new Error('Desktop request timed out.'));},longRequest?65000:10000);
      waiting.set(requestId,{resolve,reject,timer});
      process.stdout.write(JSON.stringify({studioWake:process.env.CLOSECRAB_WAKE_SECRET,requestId,operation,sessionId,payload})+'\n');
    });
    const sessions=new Map();
    const update=data=>{
      for(const row of data.sessions||[]){
        let session=sessions.get(row.id);
        if(!session&&row.port&&row.token){session=new (require('./session/desktop'))({id:row.id,port:row.port,token:row.token,workingDir:row.workingDirectory,wake:()=>requestDesktop('wake',row.id)});sessions.set(row.id,session);}
        if(session){session.title=row.title;session.workingDir=row.workingDirectory;}
      }
      const ids=new Set((data.sessions||[]).map(s=>s.id));
      for(const [id,session] of sessions){if(!ids.has(id)){session.destroy();sessions.delete(id);}}
      return data;
    };
    syncShared=async()=>update(await requestDesktop('list'));
    createShared=async()=>{const data=update(await requestDesktop('create'));const session=sessions.get(data.createdId);if(!session)throw new Error('New desktop session unavailable');return {id:session.id,kind:'desktop'};};
    // Studio RPC stays on the private child-process pipe. The phone only sees
    // the explicitly whitelisted response returned by the desktop frontend.
    studioRpc=async(operation,payload={})=>{
      if(!/^studio\.(snapshot|company|monitor|history|large_task|connections|action)$/.test(operation))
        throw new Error('Unsupported Studio operation.');
      if(!payload||typeof payload!=='object'||Array.isArray(payload))throw new Error('Studio payload must be an object.');
      const encoded=Buffer.byteLength(JSON.stringify(payload));
      if(encoded>128*1024)throw new Error('Studio request is too large.');
      return requestDesktop(operation,null,payload);
    };
    shared=new (require('./session/desktop'))({
      id:process.env.CLOSECRAB_SHARED_ID,port:Number(process.env.CLOSECRAB_SHARED_PORT),
      token:process.env.CLOSECRAB_SHARED_TOKEN,workingDir:config.baseDir,
      wake:()=>requestDesktop('wake',process.env.CLOSECRAB_SHARED_ID)
    });
    sessions.set(shared.id,shared);
    sessionManager.list=()=>[...sessions.values()].map(s=>({id:s.id,title:s.title||'新会话',workingDirectory:s.workingDir,startTime:s.startTime,alive:s.alive,ready:s.ready,model:s.model,kind:'desktop'}));
    sessionManager.has=id=>sessions.has(id);
    sessionManager.get=id=>sessions.get(id);
    sessionManager.create=()=>{throw new Error('This service shares the desktop conversation. Open it from the session list.');};
    sessionManager.destroy=()=>{throw new Error('Close this conversation from Studio.');};
  }
  const crabClient = new CrabClient({
    host: 'localhost',
    port: config.crabPort
  });

  // Team Mode: local persistent board + cloud (cross-host) board.
  const localStore = new LocalStore({ baseDir: config.baseDir });
  const backend = new BackendClient({
    backendUrl: config.backendUrl,
    key: license.ok ? license.key : null,
    deviceId: license.ok ? license.deviceId : null,
  });

  // Connected clients registry for Team Mode
  const connectedClients = new Map(); // clientId -> { clientId, username, connectedAt, ws }

  // SAFETY: destructive "kill PC process" endpoints are blocked unless the
  // request comes from the local machine (or CLOSECRAB_ALLOW_KILL=1 is set).
  // A phone on the network must never be able to terminate the PC's CloseCrab.
  function isLocalRequest(req) {
    if(config.tunnel!==false||req.headers['x-forwarded-for']||req.headers['cf-connecting-ip'])return false;
    const ip = (req.ip || req.connection?.remoteAddress || '').replace('::ffff:', '');
    return ip === '127.0.0.1' || ip === '::1' || ip === 'localhost';
  }
  function killAllowed(req) {
    return process.env.CLOSECRAB_ALLOW_KILL === '1' || isLocalRequest(req);
  }

  // REST API
  app.get('/api/sessions', async (req, res) => {
    try{if(syncShared)await syncShared();res.json(sessionManager.list());}catch(e){res.status(503).json({error:e.message});}
  });

  app.post('/api/sessions', async (req, res) => {
    try {
      if(createShared)return res.json(await createShared());
      const { workingDirectory } = req.body;
      const session = sessionManager.create({ workingDirectory });
      res.json(session);
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });

  app.delete('/api/sessions/:id', (req, res) => {
    if(shared)return res.status(409).json({error:'Manage shared conversations from Studio.'});
    sessionManager.destroy(req.params.id);
    res.json({ ok: true });
  });

  // Studio data is deliberately separate from the terminal/session API. It
  // is served only by the desktop-shared mode and is forwarded over the
  // private stdin/stdout pipe. No localStorage, API key, or arbitrary path is
  // accepted from the phone.
  const studioOperation=(value)=>({
    snapshot:'studio.snapshot',company:'studio.company',monitor:'studio.monitor',
    history:'studio.history','large-task':'studio.large_task',connections:'studio.connections',action:'studio.action'
  })[String(value||'')];
  const studioActions=new Set(['pause','resume','cancel','retry','continue','restore','trash.restore','open','nudge','refresh']);
  const studioRequest=async(operation,payload)=>{
    if(!studioRpc)throw new Error('Studio state is available only from a shared desktop session.');
    if(operation==='studio.action'){
      const action=payload&&payload.action;
      if(typeof action!=='string'||!studioActions.has(action))throw new Error('Unsupported Studio action.');
    }
    return studioRpc(operation,payload||{});
  };
  const handleStudio=async(req,res)=>{
    const operation=studioOperation(req.params.operation);
    if(!operation)return res.status(404).json({error:'Unknown Studio operation.'});
    try{
      const source=req.method==='GET'?req.query:req.body;
      const payload=source&&typeof source==='object'&&!Array.isArray(source)?{...source}:{};
      if(req.method==='GET'){
        if(payload.limit!==undefined){const limit=Number(payload.limit);if(!Number.isInteger(limit)||limit<1||limit>200)return res.status(400).json({error:'Invalid page size.'});payload.limit=limit;}
        if(payload.before!==undefined&&payload.before!==''){const before=Number(payload.before);if(!Number.isSafeInteger(before)||before<1)return res.status(400).json({error:'Invalid history cursor.'});payload.before=before;}
      }
      const data=await studioRequest(operation,payload);
      if(data===undefined||data===null)throw new Error('Desktop returned no Studio data.');
      res.json({schemaVersion:1,operation,data});
    }catch(error){const message=String(error?.message||error);const status=/Unsupported|Invalid|Unknown|too large/i.test(message)?400:/requires confirmation|rejected/i.test(message)?409:503;res.status(status).json({error:message});}
  };
  app.get('/api/studio/:operation',handleStudio);
  app.post('/api/studio/:operation',handleStudio);

  // Live CloseCrab windows with their individual WebSocket ports.
  // Once CloseCrab-Unified is rebuilt with dynamic port support, each window
  // exposes its own WS on a unique port. The frontend can connect directly
  // to send prompts / receive output (full control, not just mirror).
  app.get('/api/windows', (req, res) => {
    const SM = require('./session/manager');
    // Access the internal listRunningCrabWindows (exported via require cache)
    const windows = SM.listRunningCrabWindows ? SM.listRunningCrabWindows() : [];
    res.json(windows);
  });

  app.get('/api/status', (req, res) => {
    res.json({
      version: require('../package.json').version,
      sessions: sessionManager.count(),
      runningWindows: sessionManager.runningWindows(),
      crabConnected: crabClient.isConnected(),
      hostname: os.hostname(),
      platform: os.platform(),
      uptime: process.uptime()
    });
  });

  // License/remote status for the mobile UI (no secrets — masked key only).
  app.get('/api/license-status', (req, res) => {
    res.json({
      licensed: !!license.ok,
      edition: license.ok ? license.edition : null,
      maskedKey: license.ok ? licenseGate.maskKey(license.key) : null,
      cloudTeam: backend.enabled,
      source: license.ok ? license.source : null,
    });
  });

  app.post('/api/bridge/command', async (req, res) => {
    const { action, payload } = req.body;
    try {
      const result = await crabClient.sendCommand(action, payload);
      res.json(result);
    } catch (e) {
      res.status(502).json({ error: e.message });
    }
  });

  // Kill the CloseCrab-Unified process from mobile
  app.post('/api/kill-crab', (req, res) => {
    if (!killAllowed(req)) {
      return res.status(403).json({ ok: false, message: 'Killing PC processes is disabled for remote clients.' });
    }
    let killed = [];
    for (const name of EXE_NAMES) {
      try { execSync(`taskkill /F /IM ${name}`, { stdio: 'pipe' }); killed.push(name); } catch {}
    }
    res.json(killed.length
      ? { ok: true, message: `${killed.join(', ')} terminated` }
      : { ok: false, message: 'Process not running or already stopped' });
  });

  // === Dashboard API ===
  let backendProcess = null;
  let backendStartedAt = null;

  function isBackendRunning() {
    try {
      if (os.platform() === 'win32') {
        for (const name of EXE_NAMES) {
          const out = execSync(`tasklist /FI "IMAGENAME eq ${name}" /NH`, { stdio: 'pipe', encoding: 'utf8' });
          if (out.toLowerCase().includes(name.toLowerCase())) return true;
        }
        return false;
      } else {
        execSync('pgrep -f closecrab', { stdio: 'pipe' });
        return true;
      }
    } catch {
      return false;
    }
  }

  function getBackendPid() {
    try {
      if (os.platform() === 'win32') {
        for (const name of EXE_NAMES) {
          const out = execSync(`tasklist /FI "IMAGENAME eq ${name}" /FO CSV /NH`, { stdio: 'pipe', encoding: 'utf8' });
          const re = new RegExp('"' + name.replace('.', '\\.') + '","(\\d+)"', 'i');
          const match = out.match(re);
          if (match) return parseInt(match[1]);
        }
        return null;
      } else {
        const out = execSync('pgrep -f closecrab', { stdio: 'pipe', encoding: 'utf8' });
        return parseInt(out.trim().split('\n')[0]) || null;
      }
    } catch {
      return null;
    }
  }

  app.get('/api/backend-status', (req, res) => {
    const running = isBackendRunning();
    const pid = running ? getBackendPid() : null;
    let uptime = 0;
    if (running && backendStartedAt) {
      uptime = Math.floor((Date.now() - backendStartedAt) / 1000);
    }
    res.json({
      running,
      pid,
      uptime,
      clients: connectedClients.size
    });
  });

  app.post('/api/start-backend', (req, res) => {
    if (isBackendRunning()) {
      return res.json({ ok: true, message: 'Already running' });
    }
    try {
      let exeName = EXE_NAMES[0];
      for (const n of EXE_NAMES) { if (fs.existsSync(path.resolve(config.baseDir || '.', n))) { exeName = n; break; } }
      const exePath = path.resolve(config.baseDir || '.', exeName);
      backendProcess = spawn(exePath, [], {
        detached: true,
        stdio: 'ignore',
        cwd: config.baseDir || process.cwd()
      });
      backendProcess.unref();
      backendStartedAt = Date.now();
      res.json({ ok: true, message: 'Backend started', pid: backendProcess.pid });
    } catch (e) {
      res.json({ ok: false, message: 'Failed to start: ' + e.message });
    }
  });

  // Stop ONLY the backend process that THIS web app spawned via /api/start-backend.
  // It must never touch CloseCrab windows the user started on the PC directly.
  // We kill by the tracked PID (+ child tree on Windows), not by image name.
  app.post('/api/stop-backend', (req, res) => {
    if (!backendProcess || !backendProcess.pid) {
      return res.json({
        ok: false,
        message: 'No web-started backend to stop. Windows you opened on the PC are left running.'
      });
    }
    const pid = backendProcess.pid;
    try {
      if (os.platform() === 'win32') {
        execSync(`taskkill /F /T /PID ${pid}`, { stdio: 'pipe' });
      } else {
        try { process.kill(-pid, 'SIGTERM'); } catch { process.kill(pid, 'SIGTERM'); }
      }
      backendProcess = null;
      backendStartedAt = null;
      res.json({ ok: true, message: `Web-started backend (PID ${pid}) stopped` });
    } catch {
      backendProcess = null;
      backendStartedAt = null;
      res.json({ ok: false, message: 'Process not running or already stopped' });
    }
  });

  app.post('/api/kill-all', (req, res) => {
    if (!killAllowed(req)) {
      return res.status(403).json({ ok: false, message: 'Killing PC processes is disabled for remote clients.' });
    }
    let killed = [];
    try {
      if (os.platform() === 'win32') {
        try { execSync('taskkill /F /IM closecrab-unified.exe', { stdio: 'pipe' }); killed.push('closecrab-unified.exe'); } catch {}
        try { execSync('taskkill /F /IM closecrab.exe', { stdio: 'pipe' }); killed.push('closecrab.exe'); } catch {}
        try { execSync('taskkill /F /IM closecrab-web.exe', { stdio: 'pipe' }); killed.push('closecrab-web.exe'); } catch {}
      } else {
        try { execSync('pkill -f closecrab', { stdio: 'pipe' }); killed.push('closecrab*'); } catch {}
      }
      backendProcess = null;
      backendStartedAt = null;
      res.json({ ok: true, message: killed.length ? `Killed: ${killed.join(', ')}` : 'No processes found', killed });
    } catch (e) {
      res.json({ ok: false, message: 'Error: ' + e.message });
    }
  });

  // Team Mode: Leaderboard. Returns BOTH the local (this-host) board and the
  // cloud (cross-host total) board so the phone can show two tabs.
  app.get('/api/leaderboard', async (req, res) => {
    const local = localStore.leaderboard(100);
    let cloud = [];
    if (backend.enabled) {
      cloud = await backend.leaderboard();
    }
    res.json({ local, cloud, cloudEnabled: backend.enabled });
  });

  // Team Mode: submit a game score. Persists locally and pushes to the cloud
  // board (fire-and-forget; cloud failure never blocks the local record).
  app.post('/api/team/score', async (req, res) => {
    const { username, score, badges } = req.body || {};
    const name = (username && String(username).trim()) || 'Anonymous';
    localStore.recordScore(name, score, badges);
    if (backend.enabled) {
      backend.pushScore({ username: name, score, badges }).catch(() => {});
    }
    res.json({ ok: true });
  });

  // Team Mode: Connected clients list (live, in-memory) + cloud online members.
  app.get('/api/clients', async (req, res) => {
    const local = [];
    for (const [clientId, client] of connectedClients) {
      local.push({
        clientId,
        username: client.username || 'Anonymous',
        connectedAt: client.connectedAt
      });
    }
    let cloud = [];
    if (backend.enabled) {
      cloud = await backend.online();
    }
    res.json({ local, cloud, cloudEnabled: backend.enabled });
  });

  // WebSocket keepalive
  const interval = setInterval(() => {
    wss.clients.forEach((ws) => {
      if (ws.isAlive === false) return ws.terminate();
      ws.isAlive = false;
      ws.ping();
    });
  }, 15000);
  wss.on('close', () => clearInterval(interval));

  // WebSocket: terminal I/O
  wss.on('connection', (ws, req) => {
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    const url = new URL(req.url, `http://${req.headers.host}`);
    const sessionId = url.searchParams.get('session');

    if (config.token) {
      const authToken = url.searchParams.get('token');
      if (authToken !== config.token) {
        ws.close(4001, 'Unauthorized');
        return;
      }
    }

    // Assign a unique clientId for Team Mode
    const clientId = crypto.randomUUID();
    ws.clientId = clientId;
    connectedClients.set(clientId, {
      clientId,
      username: 'Anonymous',
      connectedAt: new Date().toISOString(),
      score: 0,
      badges: [],
      ws
    });

    // Send the clientId to the client
    ws.send(JSON.stringify({ type: 'connected', clientId }));

    if (!sessionId || !sessionManager.has(sessionId)) {
      ws.close(4004, 'Session not found');
      return;
    }

    const session = sessionManager.get(sessionId);
    if(session.kind==='desktop'){
      const send=value=>{if(ws.readyState===ws.OPEN)ws.send(JSON.stringify(value));};
      send({type:'shared',ready:session.ready,online:session.alive,snapshot:true});
      send({type:'snapshot',events:session.events});
      send({type:'output',data:session.buffer});
      const data=value=>send({type:'output',data:value});
      const state=value=>send({type:'shared',...value});
      const event=value=>send({type:'agent_event',event:value});
      session.on('data',data);session.on('state',state);session.on('event',event);
      for(const choice of session.choices.values())event(choice);
      ws.on('message',async raw=>{
        try{
          const message=JSON.parse(raw);
          if(message.type==='input'){
            if(message.data==='\u001b'||message.data==='\u0003')session.send({type:'interrupt'});
            else {const content=String(message.data||'').replace(/\r$/,'');await session.submit(content);send({type:'input_accepted',content});}
          }
          if(message.type==='addition'){
            await session.addition(message);
            send({type:'input_accepted',content:message.content});
          }
          if(message.type==='answer')session.answer(message);
        }catch(error){send({type:'input_error',error:error.message});}
      });
      ws.on('close',()=>{session.removeListener('data',data);session.removeListener('state',state);session.removeListener('event',event);connectedClients.delete(clientId);});
      return;
    }

    // Only send buffer on first connection (not reconnects)
    const isReconnect = url.searchParams.get('reconnect') === '1';
    if (!isReconnect && session.buffer.length > 0) {
      ws.send(JSON.stringify({ type: 'output', data: session.buffer }));
    }

    const onData = (data) => {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ type: 'output', data }));
      }
    };
    session.on('data', onData);

    ws.on('message', (msg) => {
      try {
        const parsed = JSON.parse(msg);
        if (parsed.type === 'input') {
          session.write(parsed.data);
        } else if (parsed.type === 'resize') {
          session.resize(parsed.cols, parsed.rows);
        } else if (parsed.type === 'register') {
          // Update username for this client
          const client = connectedClients.get(clientId);
          if (client && parsed.username) {
            client.username = parsed.username;
            // Announce presence to the cloud team board (fire-and-forget).
            if (backend.enabled) {
              backend.heartbeat({ username: parsed.username }).catch(() => {});
            }
          }
        }
      } catch {}
    });

    ws.on('close', () => {
      session.removeListener('data', onData);
      connectedClients.delete(clientId);
    });
  });

  server.listen(config.port, config.host, () => {
    const interfaces = os.networkInterfaces();
    console.log(`\n  CloseCrab-Web v${require('../package.json').version}`);
    console.log(`  ─────────────────────────────────────`);
    console.log(`  Local:   http://localhost:${config.port}`);

    for (const [name, addrs] of Object.entries(interfaces)) {
      for (const addr of addrs) {
        if (addr.family === 'IPv4' && !addr.internal) {
          console.log(`  LAN:     http://${addr.address}:${config.port}`);
        }
      }
    }

    if (config.token) {
      console.log(`  Auth:    Token required`);
      console.log(`  Token:   ${config.token}`);
      console.log(`  URL:     http://localhost:${config.port}/?token=${config.token}`);
    }
    console.log(`  Bridge:  ws://localhost:${config.crabPort}`);
    console.log(`  ─────────────────────────────────────\n`);

    // Auto-start a cloudflared tunnel so the phone can connect from any
    // network (different WiFi / mobile data) without a VPN or same-LAN.
    if (config.tunnel !== false) {
      startTunnel(config);
    }
  });

  // Shared desktop sessions already have a dedicated bridge per session.
  if(!process.env.CLOSECRAB_SHARED_ID)crabClient.connect();
}

// startTunnel finds cloudflared and exposes the local web server publicly,
// printing the public URL (with token) the moment cloudflared reports it.
function startTunnel(config) {
  const candidates = [
    process.env.CLOUDFLARED_PATH,
    path.join(__dirname,'..',process.platform==='win32'?'cloudflared.exe':'cloudflared'),
    path.join(config.baseDir || '.', 'cloudflared.exe'),
    'G:/CMakePJ/CloseCrab-Unified/build/Release/cloudflared.exe',
    'G:/CMakePJ/CloseCrab-Unified/extensions/mobile-web/cloudflared.exe',
    'C:/Program Files/CloseCrab-Unified/cloudflared.exe',
  ].filter(Boolean);

  let cfPath = null;
  for (const p of candidates) { try { if (fs.existsSync(p)) { cfPath = p; break; } } catch {} }

  if (!cfPath) cfPath=process.platform==='win32'?'cloudflared.exe':'cloudflared';

  try {
    tunnelProcess = spawn(cfPath, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${config.port}`], {
      windowsHide: true,
    });
    let printed = false,tail='';
    const onChunk = (buf) => {
      const text = tail+buf.toString();tail=text.slice(-4096);
      const m = text.match(/https:\/\/[^\s]+\.trycloudflare\.com/);
      if (m && !printed) {
        printed = true;
        const sep = config.token ? `/?token=${config.token}` : '';
        console.log(`\n  ✓ Remote access ready (works from any network):`);
        console.log(`    ${m[0]}${sep}\n`);
      }
    };
    tunnelProcess.stdout && tunnelProcess.stdout.on('data', onChunk);
    tunnelProcess.stderr && tunnelProcess.stderr.on('data', onChunk);
    tunnelProcess.on('error', (e) => console.log(`  Tunnel:  failed to start cloudflared (${e.message})`));
    tunnelProcess.on('exit',code=>console.log('  Tunnel stopped (exit '+code+'). LAN access remains available; restart remote access to reconnect.'));
  } catch (e) {
    console.log(`  Tunnel:  failed to start cloudflared (${e.message})`);
  }
}

// Kill the tunnel child process when the web server exits.
function killTunnel() {
  if (tunnelProcess) {
    try { tunnelProcess.kill(); } catch {}
    tunnelProcess = null;
  }
}
process.on('exit', killTunnel);
process.on('SIGINT', () => { killTunnel(); process.exit(0); });
process.on('SIGTERM', () => { killTunnel(); process.exit(0); });

module.exports = { startServer };
