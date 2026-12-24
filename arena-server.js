// 새싹 왕국 아레나 서버 (비동기 PVP · 쿠키런 킹덤식 방어덱)
// 실행: npm start  (= node arena-server.js, Node 18+, 외부 패키지 없음)
//
// 환경변수
//   PORT            포트 (기본 8787, 호스팅이 자동으로 넣어 줌)
//   DATA_DIR        데이터 폴더 (호스팅의 영구 볼륨 경로, 예: /data). 없으면 이 파일 옆
//   AUTH            "ugs"(기본) = Unity 로그인 토큰 확인 / "off" = 확인 안 함 (내 PC 테스트용)
//   UGS_PROJECT_ID  (선택) Unity 프로젝트 ID. 넣으면 다른 프로젝트의 토큰을 거부
//   DAILY_ATTACKS   하루 최대 공격 횟수 (기본 100)
//   ADMIN_KEY       (선택) 우편을 보낼 때 쓰는 비밀 키 (영문·숫자). 없으면 우편 보내기 기능이 꺼짐
//
// 인증: 모든 요청에 "Authorization: Bearer <Unity Authentication 액세스 토큰>".
//       서버가 Unity 공개키(JWKS)로 서명을 확인하고, 토큰 안의 플레이어 ID(sub)를 그 사람의 ID로 쓴다.
//       → 남의 ID로 결과를 보내거나 방어 팀을 바꿀 수 없다.
//
// 엔드포인트 (모두 JSON)
//   POST /defense      { name, units:[...] }               방어 팀 등록 (수치 검증)
//   GET  /opponents                                       상대 3팀 + 매치 ID (모자라면 서버가 정한 점수의 봇 자리)
//   POST /start        { matchId }                        전투 시작 기록
//   POST /result       { matchId, win }                   결과 → { rating, delta }
//   GET  /me                                              내 레이팅 · 방어 기록 · 시즌 정보
//   POST /season/claim                                    지난 시즌 보상 받기 (한 번만) → { gems, coins, tier }
//   GET  /leaderboard                                     상위 50
//   GET  /friends                                         친구 목록 (방어 팀 포함, 친선전용)
//   POST /friends/add    { code }                         친구 코드로 추가 (서로 친구가 됨)
//   POST /friends/remove { playerId }                     친구 삭제 (양쪽 모두)
//   GET  /mail                                            지금 받을 수 있는 우편 (전체 공지 + 나에게만 온 우편)
//   GET  /admin                                           우편 보내기 웹 페이지 (관리자 키 입력)
//   GET  /admin/player?code=친구코드 (X-Admin-Key)         친구 코드 주인 확인
//   POST /admin/mail     (X-Admin-Key) { title, body, gems, gold, berries, stdTickets, pickTickets, destinyTickets, fateTickets, days, to }  to = 받을 유저의 친구 코드 (여러 명은 배열이나 쉼표). 없으면 전체
//   GET  /admin/mail     (X-Admin-Key)                    보낸 우편 목록 · DELETE /admin/mail?id=... 삭제
//   GET  /health                                          상태
//
// 부정행위 방지 (전투는 각자 기기에서 돈다)
//   · 결과는 서버가 발급한 매치 ID로만 보고할 수 있고, 한 번만 쓸 수 있다 (10분 유효)
//   · 상대 점수는 서버가 기억한 값을 쓴다 (봇 포함) · 하루 공격 횟수 제한
//   · 방어 팀: 존재하는 영웅만, 중복 없이 5명 이하, 레벨·별·스킬·룬 수치 상한 검사

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 8787;
const DATA_DIR = process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || __dirname; // Railway 볼륨을 붙이면 자동으로 그 경로
const AUTH = (process.env.AUTH || 'ugs').toLowerCase();
const PROJECT_ID = process.env.UGS_PROJECT_ID || '';
const DAILY_ATTACKS = Number(process.env.DAILY_ATTACKS) || 100;
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const MAX_FRIENDS = 50;
const MIN_BATTLE_SEC = 0; // 빨리 끝난 전투도 인정 (매치 ID 1회용 · 하루 횟수 제한으로 막는다)
const MATCH_TTL = 10 * 60 * 1000;
try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) { /* 이미 있음 */ }
const FILE = path.join(DATA_DIR, 'arena-data.json');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');

const GAME = JSON.parse(fs.readFileSync(path.join(__dirname, 'game-data.json'), 'utf8'));
const HERO_IDS = new Set(GAME.heroes);
const L = GAME.limits;

// ───────────── 저장 (원자적 쓰기 + 하루 1번 백업, 7개 보관) ─────────────
let db = { players: {}, season: 0 };
try { db = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) { /* 처음 실행 */ }
db.players = db.players || {};
db.mails = db.mails || [];
// 새싹왕국 리버스: 한 번만 모든 유저(아레나·친구) 기록과 우편을 비운다
const REBIRTH = 1;
if ((db.rebirth || 0) < REBIRTH) {
  db.players = {};
  db.mails = [];
  db.rebirth = REBIRTH;
  setTimeout(() => { dirty = true; flush(); console.log('리버스: 유저 데이터·우편 초기화 완료'); }, 0);
}
// 아레나 시즌 초기화 (한 번만): 레이팅·지난 시즌 기록을 지우고 새 시즌 1로 시작. 방어 팀·친구는 유지
const SEASON_RESET = 1;
if ((db.seasonReset || 0) < SEASON_RESET) {
  for (const p of Object.values(db.players)) {
    p.rating = 1000;
    p.played = false;
    p.lastSeason = null;
  }
  db.season = 'reset'; // 아래 rollSeason이 보상 없이 지금 시즌으로 맞춘다
  db.seasonReset = SEASON_RESET;
  setTimeout(() => { rollSeason(); dirty = true; flush(); console.log('아레나 시즌 초기화 완료 → 시즌', db.season); }, 0);
}
// 친구 코드 → 플레이어 ID
const codes = {};
for (const p of Object.values(db.players)) if (p.code) codes[p.code] = p.playerId;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 헷갈리는 0/O, 1/I 제외
function newCode() {
  for (;;) {
    let c = '';
    for (let i = 0; i < 8; i++) c += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
    if (!codes[c]) return c;
  }
}
let dirty = false;
function flush() {
  if (!dirty) return;
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db));
  fs.renameSync(tmp, FILE); // 쓰는 도중 꺼져도 파일이 깨지지 않는다
  dirty = false;
}
setInterval(flush, 3000);
function backup() {
  try {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const day = new Date().toISOString().slice(0, 10);
    const target = path.join(BACKUP_DIR, `arena-${day}.json`);
    if (!fs.existsSync(target) && fs.existsSync(FILE)) fs.copyFileSync(FILE, target);
    const files = fs.readdirSync(BACKUP_DIR).filter((f) => f.startsWith('arena-')).sort();
    while (files.length > 7) fs.unlinkSync(path.join(BACKUP_DIR, files.shift()));
  } catch (e) { console.warn('백업 실패', e); }
}
setInterval(backup, 3600 * 1000);
backup();
process.on('SIGTERM', () => { flush(); process.exit(0); });
process.on('SIGINT', () => { flush(); process.exit(0); });

// ───────────── Unity 로그인 토큰 확인 (RS256 JWT, JWKS) ─────────────
const JWKS_URL = 'https://player-auth.services.api.unity.com/.well-known/jwks.json';
let keys = {};
let keysAt = 0;
function fetchJson(url) {
  return new Promise((resolve, reject) => {
    https.get(url, (r) => {
      let d = '';
      r.on('data', (c) => (d += c));
      r.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}
async function keyFor(kid) {
  if (!keys[kid] || Date.now() - keysAt > 6 * 3600 * 1000) {
    const set = await fetchJson(JWKS_URL);
    keys = {};
    for (const k of set.keys || []) keys[k.kid] = crypto.createPublicKey({ key: k, format: 'jwk' });
    keysAt = Date.now();
  }
  return keys[kid];
}
const b64 = (s) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
async function verify(req) {
  if (AUTH === 'off') {
    // 테스트 모드: X-Test-Player 헤더(없으면 "tester")를 플레이어 ID로
    return clean(req.headers['x-test-player'] || 'tester', 64);
  }
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const head = JSON.parse(b64(parts[0]).toString());
    const body = JSON.parse(b64(parts[1]).toString());
    if (head.alg !== 'RS256') return null;
    const key = await keyFor(head.kid);
    if (!key) return null;
    const ok = crypto.verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), key, b64(parts[2]));
    if (!ok) return null;
    const now = Date.now() / 1000;
    if (body.exp && now > body.exp + 30) return null;
    if (body.nbf && now < body.nbf - 30) return null;
    if (PROJECT_ID) {
      const aud = [].concat(body.aud || []).join(' ');
      if (body.project_id !== PROJECT_ID && !aud.includes(PROJECT_ID)) return null;
    }
    return body.sub ? clean(body.sub, 64) : null;
  } catch (e) {
    return null;
  }
}

// ───────────── 공용 ─────────────
function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 200000) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch (e) { resolve({}); } });
  });
}
const clean = (s, n) => String(s || '').replace(/[<>\n\r]/g, '').trim().slice(0, n);
const today = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10); // 한국 날짜

function elo(me, opp, win, k = 32) {
  const expected = 1 / (1 + Math.pow(10, (opp - me) / 400));
  const d = Math.round(k * ((win ? 1 : 0) - expected));
  return win ? Math.max(5, d) : Math.min(-3, d);
}

// ───────────── 시즌 (일주일, 한국 시간 목요일 0시에 바뀜) ─────────────
// 시즌 1: 2026-12-24(목) 0시 ~ 12-31(목) 0시 (12/30까지). 이후 매주 이어짐
const WEEK = 7 * 24 * 3600 * 1000;
const EPOCH = Date.UTC(2026, 11, 24, -9); // 2026-12-24 0시 KST
const seasonOf = (t) => Math.max(1, Math.floor((t - EPOCH) / WEEK) + 1);
const seasonEnds = (s) => EPOCH + s * WEEK;
// 시즌 보상: 마지막 레이팅 기준 티어
const REWARDS = [
  { min: 2000, tier: '그랜드마스터', gems: 1500, coins: 600 },
  { min: 1800, tier: '마스터', gems: 1100, coins: 450 },
  { min: 1600, tier: '다이아몬드', gems: 800, coins: 350 },
  { min: 1400, tier: '플래티넘', gems: 550, coins: 250 },
  { min: 1200, tier: '골드', gems: 350, coins: 180 },
  { min: 1000, tier: '실버', gems: 200, coins: 120 },
  { min: 0, tier: '브론즈', gems: 100, coins: 60 },
];
const rewardOf = (r) => REWARDS.find((x) => r >= x.min);

function rollSeason() {
  const now = seasonOf(Date.now());
  if (db.season === now) return;
  if (db.season === 'reset') { db.season = now; dirty = true; return; }
  if (db.season) {
    // 시즌 종료: 최종 순위·레이팅 기록 → 레이팅 절반만 남기고 초기화
    const ranked = Object.values(db.players).filter((p) => p.played).sort((a, b) => b.rating - a.rating);
    ranked.forEach((p, i) => {
      p.lastSeason = { id: db.season, rating: p.rating, rank: i + 1, claimed: false };
    });
    for (const p of Object.values(db.players)) {
      p.rating = Math.round(1000 + (p.rating - 1000) / 2);
      p.played = false;
    }
  }
  db.season = now;
  dirty = true;
}
setInterval(rollSeason, 60 * 1000);

// ───────────── 방어 팀 검증 ─────────────
const num = (v) => (typeof v === 'number' && isFinite(v) ? v : NaN);
function checkUnits(units) {
  if (!Array.isArray(units) || units.length === 0 || units.length > L.maxUnits) return '영웅 수가 올바르지 않습니다';
  const seen = new Set();
  const out = [];
  for (const u of units) {
    if (!u || !HERO_IDS.has(u.id)) return '존재하지 않는 영웅';
    if (seen.has(u.id)) return '같은 영웅 중복';
    seen.add(u.id);
    const level = num(u.level), stars = num(u.stars), skillLv = num(u.skillLv || 1), awaken = num(u.awaken || 0);
    if (!(level >= 1 && level <= L.maxLevel && Number.isInteger(level))) return '레벨 이상';
    if (!(stars >= 1 && stars <= L.maxStars && Number.isInteger(stars))) return '별 이상';
    if (!(skillLv >= 1 && skillLv <= level)) return '스킬 레벨 이상';
    if (!(awaken >= 0 && awaken <= Math.min(L.maxAwaken, stars))) return '각성 이상';
    const cap = (k, lo, hi) => { const v = num(u[k] || 0); if (!(v >= lo && v <= hi)) throw new Error(k); return v; };
    try {
      // 세트별 장착 룬 수 (룬 5칸 + 보조 1칸 = 합계 6 이하). 예전 앱은 보내지 않는다
      const sets = Array.isArray(u.sets) ? u.sets.slice(0, 16) : [];
      if (sets.some((n) => !Number.isInteger(n) || n < 0) || sets.reduce((a, n) => a + n, 0) > 6) return '룬 세트 수 이상';
      out.push({
        sets,
        skin: typeof u.skin === 'string' && /^[a-z0-9_]{1,40}$/.test(u.skin) ? u.skin : '', // 착용한 스킨 (모습만 바뀜)
        id: u.id, level, stars, skillLv, awaken,
        atk: cap('atk', 0, L.atk), def: cap('def', 0, L.def), hp: cap('hp', 0, L.hp), speed: cap('speed', 0, L.speed),
        crit: cap('crit', 0, L.crit), cdr: cap('cdr', 0, L.cdr), dmgReduce: cap('dmgReduce', 0, L.dmgReduce),
        critDmgReduce: cap('critDmgReduce', 0, L.critDmgReduce), regen: cap('regen', 0, L.regen),
        skillPower: cap('skillPower', L.skillPowerMin, L.skillPowerMax), critDmg: cap('critDmg', L.critDmgMin, L.critDmgMax),
      });
    } catch (e) {
      return '룬 수치 이상 (' + e.message + ')';
    }
  }
  return out;
}

function playerOf(id) {
  let p = db.players[id];
  if (!p) {
    p = db.players[id] = { playerId: id, name: '이름 없음', rating: 1000, power: 0, units: [], defenseLog: [], matches: {}, day: '', attacks: 0, played: false };
    dirty = true;
  }
  p.defenseLog = p.defenseLog || [];
  p.matches = p.matches || {};
  p.friends = p.friends || [];
  if (!p.code) { p.code = newCode(); codes[p.code] = p.playerId; dirty = true; }
  return p;
}
const publicTeam = (p) => ({ playerId: p.playerId, name: p.name, rating: p.rating, power: p.power, bot: false, units: p.units });

// ───────────── 우편 보내기 페이지 (/admin) ─────────────
const ADMIN_PAGE = `<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>우편 보내기</title><style>
body{font:16px/1.5 system-ui,sans-serif;background:#18243a;color:#eef2fa;margin:0;padding:20px}main{max-width:560px;margin:auto}h1{font-size:24px}h2{font-size:19px;margin-top:36px}
label{display:block;margin:14px 0 4px;color:#b8c4da}input,textarea{width:100%;box-sizing:border-box;padding:11px;border:1px solid #44577a;border-radius:8px;background:#22314e;color:#fff;font:inherit}textarea{height:96px}
.r label{display:inline-block;margin:0 18px 0 0;color:#fff}.r input{width:auto}.g{display:grid;grid-template-columns:1fr 1fr;gap:0 14px}button{padding:12px 18px;border:0;border-radius:8px;background:#f2a93b;color:#111;font:inherit;font-weight:700;cursor:pointer}button.s{background:#44577a;color:#fff;padding:7px 12px;font-weight:400}
#msg{margin:14px 0;min-height:24px;color:#ffd54f}.m{background:#22314e;border-radius:8px;padding:12px;margin:10px 0}.m small{color:#b8c4da}</style></head><body><main><h1>우편 보내기</h1>
<label for="key">관리자 키 (ADMIN_KEY)</label><input id="key" type="password" autocomplete="off">
<label>받는 사람</label><div class="r"><label><input type="radio" name="t" value="one" checked> 특정 유저</label><label><input type="radio" name="t" value="all"> 모든 유저</label></div>
<div id="cw"><label for="to">친구 코드 (여러 명은 쉼표로)</label><input id="to" autocomplete="off"></div>
<label for="title">제목</label><input id="title" maxlength="40"><label for="body">내용</label><textarea id="body" maxlength="1000"></textarea>
<div class="g" id="g"></div><p><button id="send">보내기</button></p><div id="msg" role="status"></div>
<h2>보낸 우편 <button class="s" id="list">새로고침</button></h2><div id="mails"></div></main><script>
const $=(i)=>document.getElementById(i),F=[['gems','보석'],['gold','골드'],['berries','베리'],['stdTickets','상시 뽑기권'],['pickTickets','픽업 뽑기권'],['fateTickets','운명 뽑기권'],['destinyTickets','숙명 뽑기권'],['days','유지 기간(일)']];
for(const [k,n] of F){const d=document.createElement('div'),l=document.createElement('label'),i=document.createElement('input');l.textContent=n;l.htmlFor=k;i.id=k;i.type='number';i.min=0;i.value=k==='days'?14:0;d.append(l,i);$('g').append(d)}
const all=()=>document.querySelector('[name=t]:checked').value==='all';document.querySelectorAll('[name=t]').forEach((r)=>r.onchange=()=>{$('cw').hidden=all()});
async function api(m,u,b){const r=await fetch(u,{method:m,headers:{'X-Admin-Key':encodeURIComponent($('key').value.trim())===$('key').value.trim()?$('key').value.trim():'','Content-Type':'application/json'},body:b?JSON.stringify(b):undefined});const j=await r.json();if(!r.ok)throw new Error(j.error||'실패했어요');return j}
const gifts=(m)=>F.filter(([k])=>k!=='days'&&m[k]>0).map(([k,n])=>n+' '+Number(m[k]).toLocaleString()).join(', ')||'보상 없음';
$('send').onclick=async()=>{const s=$('send');s.disabled=true;$('msg').textContent='';try{const b={title:$('title').value,body:$('body').value};for(const [k] of F)b[k]=Number($(k).value)||0;let who='모든 유저';
if(!all()){const c=$('to').value.split(',').map((x)=>x.trim()).filter(Boolean);if(!c.length)throw new Error('친구 코드를 적어 주세요');const p=[];for(const x of c)p.push(await api('GET','/admin/player?code='+encodeURIComponent(x)));b.to=p.map((x)=>x.code);who=p.map((x)=>x.name+' ('+x.code+')').join(', ')}
if(!confirm('받는 사람: '+who+'\\n보상: '+gifts(b)+'\\n\\n보낼까요?'))return;await api('POST','/admin/mail',b);$('msg').textContent=who+'에게 보냈어요';await load()}catch(e){$('msg').textContent=e.message}finally{s.disabled=false}};
async function load(){const j=await api('GET','/admin/mail');$('mails').textContent=j.mails.length?'':'보낸 우편이 없어요';for(const m of j.mails.slice().reverse()){const d=document.createElement('div'),t=document.createElement('b'),i=document.createElement('small'),x=document.createElement('button');d.className='m';t.textContent=m.title;
i.textContent='받는 사람: '+(m.toNames?m.toNames.join(', '):'모든 유저')+' · '+gifts(m)+' · '+new Date(m.expires).toLocaleDateString('ko-KR')+'까지';x.className='s';x.textContent='지우기';x.onclick=async()=>{if(!confirm('이 우편을 지울까요? 이미 받은 보상은 회수되지 않아요.'))return;try{await api('DELETE','/admin/mail?id='+m.id);await load()}catch(e){$('msg').textContent=e.message}};d.append(t,document.createElement('br'),i,document.createElement('br'),x);$('mails').append(d)}}
$('list').onclick=()=>load().catch((e)=>{$('msg').textContent=e.message});
</script></body></html>`;

// ───────────── 라우팅 ─────────────
http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (req.method === 'GET' && url.pathname === '/health') {
      return send(res, 200, { ok: true, players: Object.keys(db.players).length, season: db.season, auth: AUTH });
    }
    if (req.method === 'GET' && url.pathname === '/leaderboard') {
      rollSeason();
      const top = Object.values(db.players).filter((p) => p.units && p.units.length)
        .sort((a, b) => b.rating - a.rating).slice(0, 50).map(publicTeam);
      return send(res, 200, { teams: top });
    }

    // ── 관리자: 우편 (전체 · 특정 유저) ──
    if (req.method === 'GET' && url.pathname === '/admin') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY' });
      return res.end(ADMIN_PAGE);
    }
    if (req.method === 'GET' && url.pathname === '/admin/player') {
      if (!ADMIN_KEY || req.headers['x-admin-key'] !== ADMIN_KEY) return send(res, 403, { error: '권한 없음' });
      const id = codes[String(url.searchParams.get('code') || '').trim().toUpperCase()];
      if (!id || !db.players[id]) return send(res, 404, { error: '그 친구 코드를 가진 유저가 없어요' });
      return send(res, 200, { code: db.players[id].code, name: db.players[id].name });
    }
    if (url.pathname === '/admin/mail') {
      if (!ADMIN_KEY || req.headers['x-admin-key'] !== ADMIN_KEY) return send(res, 403, { error: '권한 없음' });
      if (req.method === 'GET') return send(res, 200, { mails: db.mails });
      if (req.method === 'DELETE') {
        db.mails = db.mails.filter((m) => m.id !== url.searchParams.get('id'));
        dirty = true;
        return send(res, 200, { ok: true });
      }
      if (req.method === 'POST') {
        const b = await readBody(req);
        // 받을 유저: to가 들어 있으면 그 유저들에게만. 비어 있거나 틀린 코드면 전체로 나가지 않게 거절한다
        let to = null;
        if (b.to !== undefined && b.to !== null) {
          to = [...new Set((Array.isArray(b.to) ? b.to : String(b.to).split(',')).map((c) => String(c).trim().toUpperCase()).filter(Boolean))];
          if (!to.length) return send(res, 400, { error: '받을 유저의 친구 코드를 적어 주세요' });
          const bad = to.filter((c) => !codes[c] || !db.players[codes[c]]);
          if (bad.length) return send(res, 404, { error: '없는 친구 코드: ' + bad.join(', ') });
        }
        const n = (k, max) => Math.max(0, Math.min(max, Math.floor(Number(b[k]) || 0)));
        const m = {
          id: crypto.randomBytes(8).toString('hex'),
          title: clean(b.title, 40) || '공지', body: String(b.body || '').slice(0, 1000),
          gems: n('gems', 1e6), gold: n('gold', 1e9), berries: n('berries', 1e9),
          stdTickets: n('stdTickets', 1000), pickTickets: n('pickTickets', 1000), destinyTickets: n('destinyTickets', 1000), fateTickets: n('fateTickets', 1000),
          created: Date.now(), expires: Date.now() + Math.max(1, Math.min(365, Number(b.days) || 14)) * 24 * 3600 * 1000,
        };
        if (to) { m.to = to.map((c) => codes[c]); m.toNames = to.map((c) => `${db.players[codes[c]].name} (${c})`); }
        db.mails.push(m);
        dirty = true;
        return send(res, 200, { ok: true, mail: m });
      }
    }

    const me = await verify(req);
    if (!me) return send(res, 401, { error: '로그인이 필요합니다' });
    rollSeason();
    const p = playerOf(me);

    if (req.method === 'POST' && url.pathname === '/defense') {
      const t = await readBody(req);
      const units = checkUnits(t.units);
      if (typeof units === 'string') return send(res, 400, { error: units });
      p.name = clean(t.name, 12) || p.name;
      p.units = units;
      p.power = Math.max(0, Math.min(1e9, Number(t.power) || 0));
      p.updated = Date.now();
      dirty = true;
      return send(res, 200, { ok: true, rating: p.rating });
    }

    if (req.method === 'GET' && url.pathname === '/opponents') {
      const MONTH = 30 * 24 * 3600 * 1000;
      const all = Object.values(db.players).filter((o) => o.playerId !== me && o.units && o.units.length && Date.now() - (o.updated || 0) < MONTH);
      // 점수 차이가 작을수록 무게가 크다: 차이 0 → 1, 150 → 0.37, 300 → 0.14
      const pool = all.map((o) => ({ o, w: Math.exp(-Math.abs(o.rating - p.rating) / 150) + 0.005 }));
      const pick = [];
      while (pick.length < 3 && pool.length) {
        let total = pool.reduce((s, c) => s + c.w, 0), r = Math.random() * total, i = 0;
        for (; i < pool.length - 1; i++) { r -= pool[i].w; if (r <= 0) break; }
        pick.push(publicTeam(pool[i].o));
        pool.splice(i, 1);
      }
      // 모자라면 봇 자리: 점수는 서버가 정한다 (약간 아래 / 비슷 / 약간 위)
      const offs = [-80, 0, 80];
      for (let k = 0; pick.length < 3; k++) {
        const seed = crypto.randomInt(1, 1e9);
        pick.push({ playerId: 'bot_' + seed, name: '', rating: Math.max(600, p.rating + offs[k % 3] + crypto.randomInt(-30, 31)), power: 0, bot: true, units: [] });
      }
      // 매치 ID 발급 (새로고침하면 이전 것은 무효)
      p.matches = {};
      for (const o of pick) {
        o.matchId = crypto.randomBytes(12).toString('hex');
        p.matches[o.matchId] = { opp: o.playerId, rating: o.rating, bot: o.bot, issued: Date.now(), started: 0 };
      }
      pick.sort((a, b) => a.rating - b.rating);
      dirty = true;
      return send(res, 200, { teams: pick });
    }

    if (req.method === 'POST' && url.pathname === '/start') {
      const b = await readBody(req);
      const m = p.matches[b.matchId];
      if (!m || Date.now() - m.issued > MATCH_TTL) return send(res, 400, { error: '상대 목록이 만료되었습니다' });
      if (p.day !== today()) { p.day = today(); p.attacks = 0; }
      if (p.attacks >= DAILY_ATTACKS) return send(res, 429, { error: '오늘 공격 횟수를 모두 썼습니다' });
      if (!m.started) { m.started = Date.now(); p.attacks++; dirty = true; }
      return send(res, 200, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/result') {
      const b = await readBody(req);
      const m = p.matches[b.matchId];
      if (!m || !m.started) return send(res, 400, { error: '시작하지 않은 전투' });
      if (Date.now() - m.started > 30 * 60 * 1000) { delete p.matches[b.matchId]; return send(res, 400, { error: '만료된 전투' }); }
      delete p.matches[b.matchId]; // 한 번만
      const win = !!b.win;
      const delta = elo(p.rating, m.rating, win);
      p.rating = Math.max(0, p.rating + delta);
      p.played = true;
      if (!m.bot) {
        const opp = db.players[m.opp];
        if (opp) {
          const od = -Math.round(delta / 2); // 방어 측은 절반만 변동
          opp.rating = Math.max(0, opp.rating + od);
          opp.defenseLog = opp.defenseLog || [];
          opp.defenseLog.unshift({ attacker: p.name, attackerRating: p.rating, defended: !win, delta: od, time: Date.now() });
          if (opp.defenseLog.length > 20) opp.defenseLog.length = 20;
        }
      }
      dirty = true;
      return send(res, 200, { rating: p.rating, delta });
    }

    if (req.method === 'GET' && url.pathname === '/friends') {
      const list = p.friends.map((id) => db.players[id]).filter(Boolean)
        .map((o) => Object.assign(publicTeam(o), { code: o.code }));
      return send(res, 200, { teams: list });
    }

    if (req.method === 'POST' && url.pathname === '/friends/add') {
      const b = await readBody(req);
      const id = codes[String(b.code || '').trim().toUpperCase()];
      if (!id || !db.players[id]) return send(res, 404, { error: '그 친구 코드를 가진 유저가 없어요' });
      if (id === me) return send(res, 400, { error: '내 코드예요' });
      if (p.friends.includes(id)) return send(res, 400, { error: '이미 친구예요' });
      const o = playerOf(id);
      if (p.friends.length >= MAX_FRIENDS || o.friends.length >= MAX_FRIENDS) return send(res, 400, { error: `친구는 최대 ${MAX_FRIENDS}명이에요` });
      p.friends.push(id);
      if (!o.friends.includes(me)) o.friends.push(me);
      dirty = true;
      return send(res, 200, { ok: true, name: o.name });
    }

    if (req.method === 'POST' && url.pathname === '/friends/remove') {
      const b = await readBody(req);
      const id = String(b.playerId || '');
      p.friends = p.friends.filter((x) => x !== id);
      const o = db.players[id];
      if (o && o.friends) o.friends = o.friends.filter((x) => x !== me);
      dirty = true;
      return send(res, 200, { ok: true });
    }

    if (req.method === 'GET' && url.pathname === '/mail') {
      const now = Date.now();
      // 받는 사람 정보(to)는 유저에게 보내지 않는다
      const mine = db.mails.filter((m) => m.expires > now && (!m.to || m.to.includes(me)));
      return send(res, 200, { mails: mine.map(({ to, toNames, ...m }) => m) });
    }

    if (req.method === 'GET' && url.pathname === '/me') {
      const ls = p.lastSeason;
      return send(res, 200, {
        playerId: p.playerId, code: p.code, rating: p.rating, defenseLog: p.defenseLog,
        season: db.season, seasonEndsAt: seasonEnds(db.season),
        attacksLeft: Math.max(0, DAILY_ATTACKS - (p.day === today() ? p.attacks : 0)),
        lastSeason: ls ? { id: ls.id, rating: ls.rating, rank: ls.rank, claimed: !!ls.claimed, tier: rewardOf(ls.rating).tier, gems: rewardOf(ls.rating).gems, coins: rewardOf(ls.rating).coins } : null,
      });
    }

    if (req.method === 'POST' && url.pathname === '/season/claim') {
      const ls = p.lastSeason;
      if (!ls || ls.claimed) return send(res, 400, { error: '받을 시즌 보상이 없습니다' });
      ls.claimed = true;
      dirty = true;
      const r = rewardOf(ls.rating);
      return send(res, 200, { gems: r.gems, coins: r.coins, tier: r.tier, rank: ls.rank });
    }

    send(res, 404, { error: 'not found' });
  } catch (e) {
    send(res, 500, { error: String(e) });
  }
}).listen(PORT, () => console.log(`아레나 서버 실행 중: http://localhost:${PORT}  (인증: ${AUTH})`));
