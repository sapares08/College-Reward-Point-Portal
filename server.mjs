import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomInt, scrypt as scryptCb, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCb);
const ROOT = dirname(fileURLToPath(import.meta.url));
const PUBLIC = join(ROOT, 'public');
const DB_PATH = process.env.CAMPUS_DB || join(ROOT, 'data', 'campus.sqlite');
const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 8787);
const departments = ['CSE', 'ECE', 'MECH', 'IT', 'AIDS', 'MECHATRONICS', 'EEE', 'AGRI', 'EIE', 'BIOTECH'];
const roles = ['student', 'faculty', 'hod', 'admin'];
const sessions = new Map();
const attempts = new Map();
const mime = { '.html':'text/html; charset=utf-8', '.css':'text/css; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.svg':'image/svg+xml', '.ico':'image/x-icon' };

await mkdir(dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec(`PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
CREATE TABLE IF NOT EXISTS users (
 id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE COLLATE NOCASE,
 roll TEXT UNIQUE, dept TEXT, role TEXT NOT NULL CHECK(role IN ('student','faculty','hod','admin')),
 password_hash TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS activities (
 id INTEGER PRIMARY KEY, title TEXT NOT NULL, purpose TEXT NOT NULL, outcome TEXT NOT NULL,
 dept TEXT NOT NULL, event_at TEXT NOT NULL, points INTEGER NOT NULL CHECK(points BETWEEN 1 AND 100),
 created_by INTEGER NOT NULL REFERENCES users(id), verifier_id INTEGER NOT NULL REFERENCES users(id),
 status TEXT NOT NULL DEFAULT 'published' CHECK(status IN ('published','closed')),
 created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS activity_departments (
 activity_id INTEGER NOT NULL REFERENCES activities(id) ON DELETE CASCADE,
 dept TEXT NOT NULL, PRIMARY KEY(activity_id, dept)
);
CREATE TABLE IF NOT EXISTS activity_verifiers (
 activity_id INTEGER NOT NULL REFERENCES activities(id) ON DELETE CASCADE,
 dept TEXT NOT NULL, verifier_id INTEGER NOT NULL REFERENCES users(id),
 PRIMARY KEY(activity_id, dept), UNIQUE(activity_id, verifier_id)
);
CREATE TABLE IF NOT EXISTS attendance_codes (
 id INTEGER PRIMARY KEY, activity_id INTEGER NOT NULL REFERENCES activities(id),
 code_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, issued_by INTEGER NOT NULL REFERENCES users(id),
 created_at TEXT NOT NULL, consumed_at TEXT
);
CREATE TABLE IF NOT EXISTS submissions (
 id INTEGER PRIMARY KEY, activity_id INTEGER NOT NULL REFERENCES activities(id),
 student_id INTEGER NOT NULL REFERENCES users(id), evidence TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
 submitted_at TEXT NOT NULL, decided_by INTEGER REFERENCES users(id), decided_at TEXT, decision_note TEXT,
 UNIQUE(activity_id, student_id)
);
CREATE TABLE IF NOT EXISTS awards (
 id INTEGER PRIMARY KEY, activity_id INTEGER NOT NULL REFERENCES activities(id),
 student_id INTEGER NOT NULL REFERENCES users(id), points INTEGER NOT NULL,
 source TEXT NOT NULL, awarded_at TEXT NOT NULL, awarded_by INTEGER REFERENCES users(id),
 UNIQUE(activity_id, student_id)
);
CREATE TABLE IF NOT EXISTS audit (
 id INTEGER PRIMARY KEY, actor_id INTEGER REFERENCES users(id), action TEXT NOT NULL,
 entity_type TEXT NOT NULL, entity_id INTEGER, detail TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_users_dept_role ON users(dept, role);
CREATE INDEX IF NOT EXISTS idx_activity_dept_date ON activities(dept, event_at);
CREATE INDEX IF NOT EXISTS idx_activity_verifier ON activities(verifier_id, status);
CREATE INDEX IF NOT EXISTS idx_activity_departments_dept ON activity_departments(dept, activity_id);
CREATE INDEX IF NOT EXISTS idx_activity_verifiers_staff ON activity_verifiers(verifier_id, activity_id);
CREATE INDEX IF NOT EXISTS idx_submission_status_activity ON submissions(status, activity_id);
CREATE INDEX IF NOT EXISTS idx_awards_student_time ON awards(student_id, awarded_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit(created_at DESC);`);
db.exec(`INSERT OR IGNORE INTO activity_departments(activity_id,dept) SELECT id,dept FROM activities;
INSERT OR IGNORE INTO activity_verifiers(activity_id,dept,verifier_id) SELECT a.id,a.dept,a.verifier_id FROM activities a;`);

const now = () => new Date().toISOString();
function transaction(fn) { db.exec('BEGIN IMMEDIATE'); try { const result=fn(); db.exec('COMMIT'); return result; } catch(e) { db.exec('ROLLBACK'); throw e; } }
const json = (res, status, data, extra = {}) => { res.writeHead(status, { 'Content-Type':'application/json; charset=utf-8', 'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff', ...extra }); res.end(JSON.stringify(data)); };
const fail = (res, status, message) => json(res, status, { error: message });
const clean = s => String(s ?? '').trim();
const hashCode = s => createHash('sha256').update(s).digest('hex');
const currentUser = req => { const token = parseCookies(req.headers.cookie || '').cp_session; const session = token && sessions.get(token); if (!session || session.expires < Date.now()) { if (token) sessions.delete(token); return null; } return db.prepare('SELECT id,name,email,roll,dept,role FROM users WHERE id=? AND active=1').get(session.userId) || null; };
function parseCookies(h) { return Object.fromEntries(h.split(';').map(s=>s.trim().split(/=(.*)/s).slice(0,2)).filter(x=>x.length===2)); }
function cookie(name, value, maxAge, httpOnly = true) { const secure = process.env.NODE_ENV === 'production' ? '; Secure' : ''; return `${name}=${value}; Path=/; SameSite=Strict; Max-Age=${maxAge}${httpOnly?'; HttpOnly':''}${secure}`; }
function csrfOK(req) { return parseCookies(req.headers.cookie || '').cp_csrf === req.headers['x-csrf-token']; }
async function body(req) { let raw=''; for await (const chunk of req) { raw += chunk; if (raw.length > 1_000_000) throw Object.assign(new Error('Request is too large.'), { status:413 }); } try { return raw ? JSON.parse(raw) : {}; } catch { throw Object.assign(new Error('Request must contain valid JSON.'), { status:400 }); } }
function audit(actor, action, type, id, detail='') { db.prepare('INSERT INTO audit(actor_id,action,entity_type,entity_id,detail,created_at) VALUES(?,?,?,?,?,?)').run(actor?.id ?? null, action, type, id ?? null, clean(detail).slice(0,500), now()); }
function requireRole(user, allowed) { if (!user) throw Object.assign(new Error('Sign in to continue.'), { status:401 }); if (!allowed.includes(user.role)) throw Object.assign(new Error('You do not have access to this action.'), { status:403 }); }
function scopeWhere(user, alias='') { const p = alias ? alias+'.' : ''; if (user.role==='admin') return { sql:'1=1', args:[] }; if (user.role==='hod'||user.role==='faculty') return { sql:`${p}dept=?`, args:[user.dept] }; return { sql:`${p}student_id=?`, args:[user.id] }; }
function publicUser(u) { return { id:u.id, name:u.name, email:u.email, roll:u.roll, dept:u.dept, role:u.role }; }
async function makePassword(password) { if (password.length < 12) throw Object.assign(new Error('Use a password with at least 12 characters.'), { status:400 }); const salt=randomBytes(16); const key=await scrypt(password,salt,64); return `scrypt$${salt.toString('hex')}$${Buffer.from(key).toString('hex')}`; }
async function checkPassword(password, stored) { const [kind,saltHex,keyHex]=stored.split('$'); if (kind!=='scrypt') return false; const actual=Buffer.from(await scrypt(password,Buffer.from(saltHex,'hex'),64)); const expected=Buffer.from(keyHex,'hex'); return actual.length===expected.length && timingSafeEqual(actual,expected); }
function issueSession(req,res,user) { const token=randomBytes(32).toString('base64url'); sessions.set(token,{userId:user.id,expires:Date.now()+12*60*60*1000}); const csrf=parseCookies(req.headers.cookie||'').cp_csrf || randomBytes(24).toString('base64url'); res.setHeader('Set-Cookie',[cookie('cp_session',token,43200),cookie('cp_csrf',csrf,43200,false)]); }
function activityDepartments(id) { return db.prepare('SELECT dept FROM activity_departments WHERE activity_id=? ORDER BY dept').all(id).map(x=>x.dept); }
function activityVerifiers(id) { return db.prepare(`SELECT v.id,v.name,v.dept FROM activity_verifiers av JOIN users v ON v.id=av.verifier_id WHERE av.activity_id=? ORDER BY v.dept,v.name`).all(id); }
function publicActivity(a,user=null) { const departments=activityDepartments(a.id),verifiers=activityVerifiers(a.id);return { ...a, points:Number(a.points), id:Number(a.id), created_by:Number(a.created_by), verifier_id:Number(a.verifier_id), departments, verifiers, can_verify:Boolean(user&&user.role==='faculty'&&verifiers.some(v=>Number(v.id)===Number(user.id))) }; }
function studentCanSeeActivity(user, a) { return user.role==='student' && a.status==='published' && activityDepartments(a.id).includes(user.dept); }
function getActivity(id) { return db.prepare(`SELECT a.*,v.name AS verifier_name,c.name AS creator_name FROM activities a JOIN users v ON v.id=a.verifier_id JOIN users c ON c.id=a.created_by WHERE a.id=?`).get(Number(id)); }
function award(activity, studentId, source, by) {
 const result=db.prepare(`INSERT OR IGNORE INTO awards(activity_id,student_id,points,source,awarded_at,awarded_by) VALUES(?,?,?,?,?,?)`).run(activity.id,studentId,activity.points,source,now(),by);
 if (result.changes) audit(by ? db.prepare('SELECT * FROM users WHERE id=?').get(by) : null,'points.awarded','activity',activity.id,`${activity.points} points to student ${studentId}; ${source}`);
 return Boolean(result.changes);
}
function staffForActivity(user, activity) { return user.role==='faculty' && db.prepare('SELECT 1 FROM activity_verifiers WHERE activity_id=? AND verifier_id=? AND dept=?').get(activity.id,user.id,user.dept); }
function canReadActivity(user,a) { return user.role==='admin' || user.role==='hod' || (user.role==='faculty'&&activityDepartments(a.id).includes(user.dept)) || studentCanSeeActivity(user,a); }

async function api(req,res,url) {
 const method=req.method, path=url.pathname;
 if (method==='GET' && path==='/api/session') {
   let csrf=parseCookies(req.headers.cookie||'').cp_csrf; if(!csrf){csrf=randomBytes(24).toString('base64url');res.setHeader('Set-Cookie',cookie('cp_csrf',csrf,43200,false));}
   return json(res,200,{csrf,user:currentUser(req),needsSetup:Number(db.prepare('SELECT COUNT(*) n FROM users').get().n)===0});
 }
 if (method==='POST' && !csrfOK(req)) return fail(res,403,'This page expired. Refresh it and try again.');
 if (method==='POST' && path==='/api/setup') {
   if(Number(db.prepare('SELECT COUNT(*) n FROM users').get().n)!==0)return fail(res,409,'Setup has already been completed.');
   const b=await body(req),name=clean(b.name),email=clean(b.email).toLowerCase(); if(name.length<2||!email.includes('@'))return fail(res,400,'Enter your name and a valid email address.');
   const pass=await makePassword(String(b.password||'')); const u=transaction(()=>{if(Number(db.prepare('SELECT COUNT(*) n FROM users').get().n)!==0)throw Object.assign(new Error('Setup has already been completed.'),{status:409});const r=db.prepare(`INSERT INTO users(name,email,dept,role,password_hash,created_at) VALUES(?,? ,NULL,'admin',?,?)`).run(name,email,pass,now());const created=db.prepare('SELECT * FROM users WHERE id=?').get(Number(r.lastInsertRowid));audit(created,'setup.completed','user',created.id,'Initial administrator created');return created;});issueSession(req,res,u);return json(res,201,{user:publicUser(u)});
 }
 if (method==='POST' && path==='/api/login') {
   const b=await body(req),email=clean(b.email).toLowerCase(),key=`${req.socket.remoteAddress}:${email}`,attempt=attempts.get(key)||{count:0,until:0};if(attempt.until&&attempt.until<=Date.now()){attempt.count=0;attempt.until=0;} if(attempt.until>Date.now()&&attempt.count>=6)return fail(res,429,'Too many sign-in attempts. Wait a few minutes and try again.');
   const u=db.prepare('SELECT * FROM users WHERE email=? AND active=1').get(email); const ok=u&&await checkPassword(String(b.password||''),u.password_hash); if(!ok){attempt.count++;if(attempt.count>=6)attempt.until=Date.now()+5*60*1000;attempts.set(key,attempt);audit(u||null,'auth.failed','user',u?.id||null,'Failed sign-in');return fail(res,401,'Email or password did not match.');}
   attempts.delete(key);issueSession(req,res,u);audit(u,'auth.signed_in','user',u.id,'Successful sign-in');return json(res,200,{user:publicUser(u)});
 }
 const user=currentUser(req);
 if (method==='POST' && path==='/api/logout') { if(user)audit(user,'auth.signed_out','user',user.id,'User signed out'); const token=parseCookies(req.headers.cookie||'').cp_session;if(token)sessions.delete(token);res.setHeader('Set-Cookie',[cookie('cp_session','',0),cookie('cp_csrf','',0,false)]);return json(res,200,{ok:true}); }
 if (method==='GET' && path==='/api/overview') {
   requireRole(user,roles); const dept=['faculty','student','hod'].includes(user.role)?user.dept:null;
   const st=db.prepare(`SELECT COUNT(*) n FROM users WHERE role='student' ${dept?'AND dept=?':''}`).get(...(dept?[dept]:[])).n;
   const ac=user.role==='faculty'?db.prepare(`SELECT COUNT(DISTINCT a.id) n FROM activities a WHERE a.status='published' AND (a.created_by=? OR EXISTS(SELECT 1 FROM activity_verifiers av WHERE av.activity_id=a.id AND av.verifier_id=?))`).get(user.id,user.id).n:user.role==='hod'?db.prepare(`SELECT COUNT(DISTINCT a.id) n FROM activities a WHERE a.status='published' AND (a.created_by=? OR EXISTS(SELECT 1 FROM activity_departments ad WHERE ad.activity_id=a.id AND ad.dept=?))`).get(user.id,user.dept).n:db.prepare(`SELECT COUNT(DISTINCT a.id) n FROM activities a JOIN activity_departments ad ON ad.activity_id=a.id WHERE a.status='published' ${dept?'AND ad.dept=?':''}`).get(...(dept?[dept]:[])).n;
   const pendingSql=`SELECT COUNT(*) n FROM submissions s JOIN activities a ON a.id=s.activity_id WHERE s.status='pending' ${user.role==='faculty'?'AND EXISTS(SELECT 1 FROM activity_verifiers av WHERE av.activity_id=a.id AND av.verifier_id=?)':user.role==='student'?'AND s.student_id=?':user.role==='hod'?'AND EXISTS(SELECT 1 FROM activity_departments ad WHERE ad.activity_id=a.id AND ad.dept=?)':''}`;
   const pending=db.prepare(pendingSql).get(...(user.role==='faculty'?[user.id]:user.role==='student'?[user.id]:user.role==='hod'?[user.dept]:[])).n;
   const top=user.role==='student'
     ? db.prepare(`SELECT u.id,u.name,u.roll,u.dept,COALESCE(SUM(w.points),0) points,COUNT(w.id) activities FROM users u LEFT JOIN awards w ON w.student_id=u.id WHERE u.id=? GROUP BY u.id`).all(user.id)
     : db.prepare(`SELECT u.id,u.name,u.roll,u.dept,COALESCE(SUM(w.points),0) points,COUNT(w.id) activities FROM users u LEFT JOIN awards w ON w.student_id=u.id WHERE u.role='student' ${dept?'AND u.dept=?':''} GROUP BY u.id ORDER BY points DESC,u.name LIMIT 10`).all(...(dept?[dept]:[]));
   return json(res,200,{students:Number(st),activities:Number(ac),pending:Number(pending),top,scope:dept||'all'});
 }
 if (method==='GET' && path==='/api/activities') {
   requireRole(user,roles); let rows;
   if(user.role==='admin') rows=db.prepare(`SELECT a.*,v.name verifier_name,c.name creator_name FROM activities a JOIN users v ON v.id=a.verifier_id JOIN users c ON c.id=a.created_by ORDER BY a.event_at DESC`).all();
   else if(user.role==='hod') rows=db.prepare(`SELECT DISTINCT a.*,v.name verifier_name,c.name creator_name FROM activities a JOIN users v ON v.id=a.verifier_id JOIN users c ON c.id=a.created_by LEFT JOIN activity_departments ad ON ad.activity_id=a.id WHERE ad.dept=? OR a.created_by=? ORDER BY a.event_at DESC`).all(user.dept,user.id);
   else if(user.role==='student') rows=db.prepare(`SELECT a.*,v.name verifier_name,c.name creator_name FROM activities a JOIN users v ON v.id=a.verifier_id JOIN users c ON c.id=a.created_by WHERE a.status='published' AND EXISTS(SELECT 1 FROM activity_departments ad WHERE ad.activity_id=a.id AND ad.dept=?) ORDER BY a.event_at DESC`).all(user.dept);
   else rows=db.prepare(`SELECT DISTINCT a.*,v.name verifier_name,c.name creator_name FROM activities a JOIN users v ON v.id=a.verifier_id JOIN users c ON c.id=a.created_by LEFT JOIN activity_verifiers av ON av.activity_id=a.id WHERE a.created_by=? OR av.verifier_id=? ORDER BY a.event_at DESC`).all(user.id,user.id);
   return json(res,200,{activities:rows.map(a=>publicActivity(a,user))});
 }
 if (method==='POST' && path==='/api/activities') {
   requireRole(user,['faculty','hod']); const b=await body(req); const title=clean(b.title),purpose=clean(b.purpose),outcome=clean(b.outcome),points=Number(b.points),eventAt=clean(b.eventAt);
   if(title.length<3||purpose.length<10||outcome.length<8||!Number.isInteger(points)||points<1||points>100||!Number.isFinite(Date.parse(eventAt)))return fail(res,400,'Add a title, clear purpose and completion rule, valid date, and 1–100 points.');
   const targetDepts=user.role==='hod'?[...new Set((Array.isArray(b.departments)?b.departments:[]).map(clean))]:[user.dept];
   if(!targetDepts.length||targetDepts.some(d=>!departments.includes(d)))return fail(res,400,'Select one or more valid departments for this activity.');
   const assignments=user.role==='faculty'?[{dept:user.dept,facultyId:user.id}]:Array.isArray(b.verifiers)?b.verifiers.map(x=>({dept:clean(x.dept),facultyId:Number(x.facultyId)})):[];
   if(user.role==='hod'&&(assignments.length!==targetDepts.length||targetDepts.some(d=>assignments.filter(x=>x.dept===d).length!==1)))return fail(res,400,'Assign exactly one verifier from every selected department.');
   const verified=[];
   for(const d of targetDepts){const assignment=assignments.find(x=>x.dept===d);const faculty=assignment&&db.prepare(`SELECT * FROM users WHERE id=? AND role='faculty' AND dept=? AND active=1`).get(assignment.facultyId,d);if(!faculty)return fail(res,400,`Choose an active faculty verifier from ${d}.`);verified.push({dept:d,id:Number(faculty.id),name:faculty.name});}
   const primary=verified[0];
   const id=Number(transaction(()=>{const activityId=Number(db.prepare(`INSERT INTO activities(title,purpose,outcome,dept,event_at,points,created_by,verifier_id,status,created_at) VALUES(?,?,?,?,?,?,?,?, 'published',?)`).run(title,purpose,outcome,targetDepts[0],eventAt,points,user.id,primary.id,now()).lastInsertRowid);for(const d of targetDepts)db.prepare('INSERT INTO activity_departments(activity_id,dept) VALUES(?,?)').run(activityId,d);for(const v of verified)db.prepare('INSERT INTO activity_verifiers(activity_id,dept,verifier_id) VALUES(?,?,?)').run(activityId,v.dept,v.id);audit(user,'activity.created','activity',activityId,`${title}; ${points} points; departments ${targetDepts.join(', ')}`);return activityId;}));
   return json(res,201,{activity:publicActivity(getActivity(id),user)});
 }
 const codeMatch=path.match(/^\/api\/activities\/(\d+)\/code$/);
 if(method==='POST'&&codeMatch){requireRole(user,['faculty']);const a=getActivity(codeMatch[1]);if(!a||!staffForActivity(user,a))return fail(res,403,'Only the faculty member assigned to this activity can issue its attendance code.');db.prepare('UPDATE attendance_codes SET expires_at=? WHERE activity_id=? AND consumed_at IS NULL').run(Date.now(),a.id);const code=String(randomInt(100000,1000000)),expiry=Date.now()+10*60*1000;db.prepare('INSERT INTO attendance_codes(activity_id,code_hash,expires_at,issued_by,created_at) VALUES(?,?,?,?,?)').run(a.id,hashCode(code),expiry,user.id,now());audit(user,'attendance.code_issued','activity',a.id,'Short-lived 10-minute code');return json(res,201,{code,expiresAt:new Date(expiry).toISOString()});}
 const checkinMatch=path.match(/^\/api\/activities\/(\d+)\/checkin$/);
 if(method==='POST'&&checkinMatch){requireRole(user,['student']);const b=await body(req),key=`attendance:${user.id}`,prior=attempts.get(key)||{count:0,until:0};if(prior.until>Date.now()&&prior.count>=8)return fail(res,429,'Too many code attempts. Wait a minute and try again.');const a=getActivity(checkinMatch[1]);if(!a||!studentCanSeeActivity(user,a))return fail(res,404,'Activity not available to this student.');const code=clean(b.code);const active=db.prepare('SELECT * FROM attendance_codes WHERE activity_id=? AND code_hash=? AND expires_at>? ORDER BY id DESC LIMIT 1').get(a.id,hashCode(code),Date.now());if(!active){prior.count++;if(prior.count>=8)prior.until=Date.now()+60_000;attempts.set(key,prior);return fail(res,400,'That code is incorrect or expired. Ask the assigned faculty member for the current code.');}attempts.delete(key);const awarded=transaction(()=>{const ok=award(a,user.id,'Verified attendance code',null);db.prepare('UPDATE attendance_codes SET consumed_at=? WHERE id=?').run(now(),active.id);return ok;});if(!awarded)return fail(res,409,'Your points for this activity were already recorded.');return json(res,201,{ok:true,points:a.points,awardedAt:now()});}
 const claimMatch=path.match(/^\/api\/activities\/(\d+)\/claim$/);
 if(method==='POST'&&claimMatch){requireRole(user,['student']);const a=getActivity(claimMatch[1]),b=await body(req);if(!a||!studentCanSeeActivity(user,a))return fail(res,404,'Activity not available to this student.');if(db.prepare('SELECT 1 FROM awards WHERE activity_id=? AND student_id=?').get(a.id,user.id))return fail(res,409,'Your points for this activity are already recorded.');const evidence=clean(b.evidence);if(evidence.length<10)return fail(res,400,'Describe what you completed in at least 10 characters.');try{const id=Number(db.prepare(`INSERT INTO submissions(activity_id,student_id,evidence,submitted_at) VALUES(?,?,?,?)`).run(a.id,user.id,evidence,now()).lastInsertRowid);audit(user,'submission.created','submission',id,a.title);return json(res,201,{ok:true});}catch(e){if(String(e.message).includes('UNIQUE'))return fail(res,409,'You already submitted this activity.');throw e;}}
 if(method==='GET'&&path==='/api/submissions'){requireRole(user,['student','faculty','hod','admin']);let rows;if(user.role==='student')rows=db.prepare(`SELECT s.*,a.title,a.dept,a.points,u.name student_name,u.roll FROM submissions s JOIN activities a ON a.id=s.activity_id JOIN users u ON u.id=s.student_id WHERE s.student_id=? ORDER BY s.submitted_at DESC`).all(user.id);else if(user.role==='admin')rows=db.prepare(`SELECT s.*,a.title,a.dept,a.points,u.name student_name,u.roll FROM submissions s JOIN activities a ON a.id=s.activity_id JOIN users u ON u.id=s.student_id ORDER BY s.submitted_at DESC`).all();else if(user.role==='hod')rows=db.prepare(`SELECT s.*,a.title,a.dept,a.points,u.name student_name,u.roll FROM submissions s JOIN activities a ON a.id=s.activity_id JOIN users u ON u.id=s.student_id WHERE EXISTS(SELECT 1 FROM activity_departments ad WHERE ad.activity_id=a.id AND ad.dept=?) ORDER BY s.submitted_at DESC`).all(user.dept);else rows=db.prepare(`SELECT s.*,a.title,a.dept,a.points,u.name student_name,u.roll FROM submissions s JOIN activities a ON a.id=s.activity_id JOIN users u ON u.id=s.student_id WHERE EXISTS(SELECT 1 FROM activity_verifiers av WHERE av.activity_id=a.id AND av.verifier_id=?) ORDER BY s.submitted_at DESC`).all(user.id);return json(res,200,{submissions:rows});}
 const decisionMatch=path.match(/^\/api\/submissions\/(\d+)\/decision$/);
 if(method==='POST'&&decisionMatch){requireRole(user,['faculty']);const b=await body(req),id=Number(decisionMatch[1]),s=db.prepare(`SELECT s.*,a.title,a.points FROM submissions s JOIN activities a ON a.id=s.activity_id WHERE s.id=?`).get(id);if(!s||!staffForActivity(user,{id:s.activity_id}))return fail(res,403,'Only the faculty member assigned to this activity and department can decide this submission.');if(s.status!=='pending')return fail(res,409,'This submission has already been decided.');const ok=b.decision==='approve',note=clean(b.note);if(!ok&&note.length<5)return fail(res,400,'Give a clear reason when rejecting a submission.');const changed=transaction(()=>{const n=db.prepare(`UPDATE submissions SET status=?,decided_by=?,decided_at=?,decision_note=? WHERE id=? AND status='pending'`).run(ok?'approved':'rejected',user.id,now(),note,id).changes;if(!n)return false;if(ok)award({id:s.activity_id,points:s.points},s.student_id,'Faculty verified completion',user.id);audit(user,ok?'submission.approved':'submission.rejected','submission',id,note);return true;});if(!changed)return fail(res,409,'This submission has already been decided.');return json(res,200,{ok:true});}
 if(method==='GET'&&path==='/api/ledger'){requireRole(user,['student','faculty','hod','admin']);const requested=Number(url.searchParams.get('studentId')||user.id);const target=db.prepare(`SELECT id,name,roll,dept,role FROM users WHERE id=? AND role='student'`).get(requested);if(!target)return fail(res,404,'Student not found.');if(user.role==='student'&&target.id!==user.id)return fail(res,403,'Students can view only their own passbook.');if(['faculty','hod'].includes(user.role)&&target.dept!==user.dept)return fail(res,403,'This student is outside your department.');const items=db.prepare(`SELECT w.*,a.title,a.purpose,u.name verifier_name FROM awards w JOIN activities a ON a.id=w.activity_id LEFT JOIN users u ON u.id=w.awarded_by WHERE w.student_id=? ORDER BY w.awarded_at DESC`).all(target.id);return json(res,200,{student:target,points:items.reduce((n,x)=>n+x.points,0),items});}
 if(method==='GET'&&path==='/api/students'){requireRole(user,['admin','hod','faculty']);const q=`%${clean(url.searchParams.get('q'))}%`;const rows=user.role==='admin'?db.prepare(`SELECT id,name,email,roll,dept FROM users WHERE role='student' AND (name LIKE ? OR roll LIKE ?) ORDER BY name LIMIT 30`).all(q,q):db.prepare(`SELECT id,name,email,roll,dept FROM users WHERE role='student' AND dept=? AND (name LIKE ? OR roll LIKE ?) ORDER BY name LIMIT 30`).all(user.dept,q,q);return json(res,200,{students:rows});}
 if(method==='GET'&&path==='/api/users'){requireRole(user,['admin','hod']);const rows=user.role==='admin'?db.prepare(`SELECT id,name,email,roll,dept,role,active,created_at FROM users ORDER BY dept,role,name`).all():db.prepare(`SELECT id,name,email,roll,dept,role,active,created_at FROM users WHERE role='faculty' ORDER BY dept,name`).all();return json(res,200,{users:rows});}
 if(method==='POST'&&path==='/api/users'){requireRole(user,['admin']);const b=await body(req),name=clean(b.name),email=clean(b.email).toLowerCase(),role=clean(b.role),dept=clean(b.dept)||null,roll=clean(b.roll).toUpperCase()||null;if(name.length<2||!email.includes('@')||!roles.includes(role)||((role!=='admin')&&!departments.includes(dept))||(role==='student'&&!roll))return fail(res,400,'Check name, email, role, department, and student roll number.');const password=await makePassword(String(b.password||''));try{const id=Number(db.prepare(`INSERT INTO users(name,email,roll,dept,role,password_hash,created_at) VALUES(?,?,?,?,?,?,?)`).run(name,email,roll,dept,role,password,now()).lastInsertRowid);audit(user,'user.created','user',id,`${role}; ${dept||'institution'}`);return json(res,201,{user:publicUser(db.prepare('SELECT * FROM users WHERE id=?').get(id))});}catch(e){if(String(e.message).includes('UNIQUE'))return fail(res,409,'That email or roll number is already in use.');throw e;}}
 if(method==='GET'&&path==='/api/audit'){requireRole(user,['admin','hod']);const rows=user.role==='admin'?db.prepare(`SELECT x.*,u.name actor_name FROM audit x LEFT JOIN users u ON u.id=x.actor_id ORDER BY x.created_at DESC LIMIT 300`).all():db.prepare(`SELECT x.*,u.name actor_name FROM audit x LEFT JOIN users u ON u.id=x.actor_id WHERE x.actor_id IN (SELECT id FROM users WHERE dept=?) OR (x.entity_type='activity' AND x.entity_id IN (SELECT activity_id FROM activity_departments WHERE dept=?)) ORDER BY x.created_at DESC LIMIT 300`).all(user.dept,user.dept);return json(res,200,{events:rows});}
 return fail(res,404,'Page or action not found.');
}

const server=createServer(async(req,res)=>{
 try { const url=new URL(req.url,'http://localhost'); if(url.pathname.startsWith('/api/')) { if(!['GET','POST'].includes(req.method))return fail(res,405,'Method not allowed.'); await api(req,res,url); return; }
   if(req.method!=='GET'&&req.method!=='HEAD')return fail(res,405,'Method not allowed.'); const wanted=url.pathname==='/'?'index.html':normalize(decodeURIComponent(url.pathname).replace(/^\/+/,''));const full=join(PUBLIC,wanted);if(!(full===PUBLIC||full.startsWith(PUBLIC+sep)))return fail(res,404,'Not found.');let data;try{data=await readFile(full);}catch{return fail(res,404,'Not found.');}res.writeHead(200,{'Content-Type':mime[extname(full)]||'application/octet-stream','Cache-Control':'no-cache','X-Content-Type-Options':'nosniff','Referrer-Policy':'same-origin','X-Frame-Options':'DENY','Content-Security-Policy':"default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'"});res.end(req.method==='HEAD'?undefined:data);
 } catch(e) { if(!e.status||e.status>=500)console.error(e); if(!res.headersSent)fail(res,e.status||500,e.status?e.message:'The server could not complete that request.'); }
});
server.listen(PORT,HOST,()=>console.log(`Campus Passbook listening at http://${HOST}:${PORT}`));
process.on('SIGINT',()=>{server.close(()=>{db.close();process.exit(0)})});
