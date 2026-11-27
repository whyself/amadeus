import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { computeScreenFingerprint, computeTemplateDigest, stripAnsiAndControlChars } from "./policy.ts";
import {
  DEFAULT_FAST_RPC_TIMEOUT_MS,
  DEFAULT_LONG_RPC_TIMEOUT_MS,
  DEFAULT_RPC_MAX_FRAME_BYTES,
} from "./types.ts";
import type {
  HerdrAgentStatus,
  HerdrCoreBackend,
  HerdrCoreEvent,
  HerdrCoreHelloInfo,
  HerdrDocResult,
  HerdrExitReason,
  HerdrForegroundInfo,
  HerdrMachineInfo,
  HerdrPutParams,
  HerdrPutResult,
  HerdrReadScreenResult,
  HerdrRemoteTranscriptCandidate,
  HerdrRemoteTranscriptReadResult,
  HerdrRemoteTranscriptScanResult,
  HerdrRunParams,
  HerdrRunResult,
  HerdrSendParams,
  HerdrSendResult,
  HerdrTemplateInfo,
  HerdrTerminalInfo,
} from "./types.ts";

const ALLOWED_ENV_KEYS = new Set<string>([
  "PATH",
  "Path",
  "PATHEXT",
  "SystemRoot",
  "SYSTEMROOT",
  "COMSPEC",
  "ComSpec",
  "WINDIR",
  "USERPROFILE",
  "HOME",
  "HOMEDRIVE",
  "HOMEPATH",
  "LOCALAPPDATA",
  "APPDATA",
  "TEMP",
  "TMP",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_RUNTIME_DIR",
  "HERDR_SESSION",
]);

const REQUIRED_CORE_METHODS: readonly string[] = [
  "hello",
  "terminal.list",
  "terminal.get",
  "terminal.read",
  "terminal.run",
  "terminal.send",
  "terminal.keys",
  "terminal.interrupt",
  "terminal.kill",
  "terminal.rm",
  "events.subscribe",
];

const MAX_STDERR_BYTES = 16 * 1024;
const REMOTE_PROBE_TIMEOUT_SEC = 8;
const REMOTE_PROBE_RPC_TIMEOUT_MS = 10_000;
const REMOTE_PROBE_MAX_CHUNK_BYTES = 4 * 1024 * 1024;
const REMOTE_FILE_IDENTITY_PATTERN = /^\d+:\d+$/;

const REMOTE_TRANSCRIPT_PROBE_PYTHON = [
  "import base64,json,os,shutil,sqlite3,stat,sys,tempfile,urllib.parse",
  "MAX_FILE=16*1024*1024",
  "MAX_DB=32*1024*1024",
  "MAX_SCAN=400",
  "INIT_HEAD=32*1024",
  "MAX_HEAD=512*1024",
  "O_NOFOLLOW=getattr(os,'O_NOFOLLOW',0)",
  "def emit(obj): sys.stdout.write(json.dumps(obj,separators=(',',':'))); sys.exit(0)",
  "if os.name!='posix': emit({'ok':False,'reason':'unsupported_platform'})",
  "raw_home=os.environ.get('HOME','')",
  "if not raw_home or not os.path.isabs(raw_home): emit({'ok':False,'reason':'missing_home'})",
  "try:",
  " hst=os.lstat(raw_home)",
  " if stat.S_ISLNK(hst.st_mode) or not stat.S_ISDIR(hst.st_mode): emit({'ok':False,'reason':'missing_home'})",
  "except Exception: emit({'ok':False,'reason':'missing_home'})",
  "home=os.path.realpath(raw_home)",
  "mode=sys.argv[1] if len(sys.argv)>1 else ''",
  "agent=sys.argv[2] if len(sys.argv)>2 else ''",
  "ROOT_PARTS={'claude-code':[['.claude','projects']],'codex':[['.codex','sessions'],['.codex','archived_sessions']],'antigravity':[['.gemini','antigravity','brain'],['.gemini','antigravity-cli','brain'],['.gemini','antigravity-ide','brain']]}",
  "if agent not in ROOT_PARTS: emit({'ok':False,'reason':'read_error'})",
  "def inside(real_root,real_target):",
  " try: return os.path.commonpath([real_root,real_target])==real_root",
  " except Exception: return False",
  "def verify_dir_chain(base_dir,parts):",
  " cur=base_dir",
  " for seg in parts:",
  "  if not seg or seg in ('.','..') or '/' in seg or '\\x00' in seg: return None",
  "  cur=os.path.join(cur,seg)",
  "  try:",
  "   st=os.lstat(cur)",
  "   if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode): return None",
  "  except Exception: return None",
  " real_cur=os.path.realpath(cur)",
  " if not inside(base_dir,real_cur): return None",
  " return (cur,real_cur)",
  "def open_safe(root_parts,rel_parts,max_bytes):",
  " try:",
  "  verified_root=verify_dir_chain(home,root_parts)",
  "  if not verified_root: return None",
  "  root_dir,real_root=verified_root",
  "  if not rel_parts: return None",
  "  if len(rel_parts)>1:",
  "   verified_parent=verify_dir_chain(root_dir,rel_parts[:-1])",
  "   if not verified_parent: return None",
  "   parent_dir,_=verified_parent",
  "  else:",
  "   parent_dir=root_dir",
  "  leaf=rel_parts[-1]",
  "  if not leaf or leaf in ('.','..') or '/' in leaf or '\\x00' in leaf: return None",
  "  full=os.path.join(parent_dir,leaf)",
  "  lst=os.lstat(full)",
  "  if stat.S_ISLNK(lst.st_mode) or not stat.S_ISREG(lst.st_mode) or lst.st_size>max_bytes: return None",
  "  real_full=os.path.realpath(full)",
  "  if not inside(real_root,real_full): return None",
  "  fd=os.open(full,os.O_RDONLY|O_NOFOLLOW)",
  "  try:",
  "   fst=os.fstat(fd)",
  "   if not stat.S_ISREG(fst.st_mode) or fst.st_size>max_bytes or fst.st_dev!=lst.st_dev or fst.st_ino!=lst.st_ino:",
  "    os.close(fd); return None",
  "   return (fd,fst)",
  "  except Exception:",
  "   os.close(fd); return None",
  " except Exception: return None",
  "def read_head(fd,size):",
  " if size<=0: return ([],False)",
  " n=min(size,INIT_HEAD)",
  " data=os.pread(fd,n,0)",
  " if len(data)<size and b'\\n' not in data and n<MAX_HEAD:",
  "  n=min(size,MAX_HEAD)",
  "  data=os.pread(fd,n,0)",
  " if len(data)<size and b'\\n' not in data: return ([],True)",
  " lines=data.decode('utf-8','replace').splitlines()",
  " if len(data)<size and len(lines)>1: lines.pop()",
  " return (lines[:10],False)",
  "def parse_ws(raw):",
  " out=[]",
  " s=(raw or '').strip()",
  " if not s: return out",
  " vals=[]",
  " try:",
  "  p=json.loads(s)",
  "  if isinstance(p,list): vals=[x for x in p if isinstance(x,str)]",
  " except Exception:",
  "  vals=[x.strip() for x in s.replace('\\r','\\n').replace(',','\\n').split('\\n') if x.strip()]",
  " for v in vals:",
  "  if v.lower().startswith('file://'):",
  "   u=urllib.parse.urlparse(v); p=urllib.parse.unquote(u.path)",
  "   if p: out.append(p)",
  "  else: out.append(v)",
  " return out",
  "def load_agy_db(brain_root_parts):",
  " res={}",
  " app_parts=brain_root_parts[:-1]",
  " opened=open_safe(app_parts,['conversation_summaries.db'],MAX_DB)",
  " if not opened: return res",
  " fd,fst=opened",
  " tmp=None",
  " try:",
  "  if fst.st_size<100: return res",
  "  tmp=tempfile.mkdtemp(prefix='amadeus-herdr-agy-')",
  "  snap=os.path.join(tmp,'s.db')",
  "  with open(snap,'wb') as out:",
  "   off=0",
  "   while off<fst.st_size:",
  "    ch=os.pread(fd,65536,off)",
  "    if not ch: break",
  "    out.write(ch); off+=len(ch)",
  "  wop=open_safe(app_parts,['conversation_summaries.db-wal'],MAX_DB)",
  "  if wop:",
  "   wfd,wst=wop",
  "   try:",
  "    with open(snap+'-wal','wb') as wout:",
  "     off=0",
  "     while off<wst.st_size:",
  "      ch=os.pread(wfd,65536,off)",
  "      if not ch: break",
  "      wout.write(ch); off+=len(ch)",
  "   finally: os.close(wfd)",
  "  conn=sqlite3.connect('file:'+snap+'?mode=ro',uri=True)",
  "  try:",
  "   conn.execute('PRAGMA query_only=ON')",
  "   cur=conn.execute(\"SELECT name FROM sqlite_master WHERE type='table' AND name='conversation_summaries'\")",
  "   if not cur.fetchone(): return res",
  "   cols={r[1] for r in conn.execute('PRAGMA table_info(conversation_summaries)')}",
  "   if 'conversation_id' not in cols: return res",
  "   has_par='parent_conversation_id' in cols",
  "   has_dep='nesting_depth' in cols",
  "   q='SELECT conversation_id,'+('workspace_uris' if 'workspace_uris' in cols else \"''\")+','+('parent_conversation_id' if has_par else \"''\")+','+('nesting_depth' if has_dep else '0')+' FROM conversation_summaries'",
  "   for cid,ws,par,dep in conn.execute(q):",
  "    if isinstance(cid,str) and cid.strip():",
  "     is_sub=(has_dep and isinstance(dep,(int,float)) and dep>0) or (has_par and isinstance(par,str) and len(par.strip())>0)",
  "     has_non_sub=(has_par or has_dep) and (not is_sub)",
  "     res[cid.strip()]={'workspacePaths':parse_ws(ws if isinstance(ws,str) else ''),'isSubagent':is_sub,'hasNonSubagentEvidence':has_non_sub}",
  "  finally: conn.close()",
  " except Exception: pass",
  " finally:",
  "  os.close(fd)",
  "  if tmp: shutil.rmtree(tmp,ignore_errors=True)",
  " return res",
  "if mode=='scan':",
  " cands=[]; trunc=False",
  " for ridx,rparts in enumerate(ROOT_PARTS[agent]):",
  "  verified=verify_dir_chain(home,rparts)",
  "  if not verified: continue",
  "  root_dir,_=verified",
  "  if agent=='antigravity':",
  "   summ=load_agy_db(rparts)",
  "   dirs=[]",
  "   try:",
  "    for ent in os.scandir(root_dir):",
  "     if ent.is_symlink() or not ent.is_dir(follow_symlinks=False): continue",
  "     st=ent.stat(follow_symlinks=False)",
  "     dirs.append((int(st.st_mtime*1000),ent.name))",
  "   except Exception: continue",
  "   dirs.sort(key=lambda x:x[0],reverse=True)",
  "   for _,dname in dirs:",
  "    if len(cands)>=MAX_SCAN: trunc=True; break",
  "    parts=[dname,'.system_generated','logs','transcript.jsonl']",
  "    opened=open_safe(rparts,parts,MAX_FILE)",
  "    if not opened: continue",
  "    fd,fst=opened",
  "    try:",
  "     hl,flt=read_head(fd,fst.st_size)",
  "     item={'rootIndex':ridx,'relPath':'/'.join(parts),'fileIdentity':f'{fst.st_dev}:{fst.st_ino}','mtimeMs':int(fst.st_mtime*1000),'birthtimeMs':int(getattr(fst,'st_birthtime',fst.st_ctime)*1000),'size':fst.st_size,'headLines':hl,'firstLineTruncated':flt}",
  "     if dname in summ: item['agySummary']=summ[dname]",
  "     cands.append(item)",
  "    finally: os.close(fd)",
  "  else:",
  "   skip={'subagents'} if agent=='claude-code' else set()",
  "   stack=[[]]",
  "   while stack:",
  "    if len(cands)>=MAX_SCAN: trunc=True; break",
  "    rel_dir=stack.pop()",
  "    abs_dir=os.path.join(root_dir,*rel_dir) if rel_dir else root_dir",
  "    subs=[]; files=[]",
  "    try:",
  "     for ent in os.scandir(abs_dir):",
  "      if ent.is_symlink(): continue",
  "      if ent.is_dir(follow_symlinks=False):",
  "       if ent.name not in skip:",
  "        st=ent.stat(follow_symlinks=False)",
  "        subs.append((int(st.st_mtime*1000),ent.name))",
  "      elif ent.is_file(follow_symlinks=False) and ent.name.endswith('.jsonl'):",
  "       files.append(ent.name)",
  "    except Exception: continue",
  "    subs.sort(key=lambda x:(x[0],x[1]))",
  "    for _,sn in subs: stack.append(rel_dir+[sn])",
  "    files.sort(reverse=True)",
  "    for fn in files:",
  "     if len(cands)>=MAX_SCAN: trunc=True; break",
  "     parts=rel_dir+[fn]",
  "     opened=open_safe(rparts,parts,MAX_FILE)",
  "     if not opened: continue",
  "     fd,fst=opened",
  "     try:",
  "      hl,flt=read_head(fd,fst.st_size)",
  "      cands.append({'rootIndex':ridx,'relPath':'/'.join(parts),'fileIdentity':f'{fst.st_dev}:{fst.st_ino}','mtimeMs':int(fst.st_mtime*1000),'birthtimeMs':int(getattr(fst,'st_birthtime',fst.st_ctime)*1000),'size':fst.st_size,'headLines':hl,'firstLineTruncated':flt})",
  "     finally: os.close(fd)",
  " emit({'ok':True,'candidates':cands,'truncated':trunc})",
  "elif mode=='read':",
  " if len(sys.argv)<7: emit({'ok':False,'reason':'read_error'})",
  " ridx=int(sys.argv[3]); rel=sys.argv[4]; exp_id=sys.argv[5]; off=int(sys.argv[6]); max_b=int(sys.argv[7]) if len(sys.argv)>7 else 4194304",
  " if ridx<0 or ridx>=len(ROOT_PARTS[agent]) or off<0 or max_b<=0 or max_b>4194304: emit({'ok':False,'reason':'read_error'})",
  " parts=[p for p in rel.split('/') if p]",
  " if not parts or any(p in ('.','..') for p in parts): emit({'ok':False,'reason':'read_error'})",
  " opened=open_safe(ROOT_PARTS[agent][ridx],parts,MAX_FILE)",
  " if not opened: emit({'ok':False,'reason':'read_error'})",
  " fd,fst=opened",
  " try:",
  "  fid=f'{fst.st_dev}:{fst.st_ino}'",
  "  if fid!=exp_id or off>fst.st_size: emit({'ok':False,'reason':'identity_mismatch'})",
  "  if fst.st_size>MAX_FILE: emit({'ok':False,'reason':'too_large'})",
  "  to_read=min(max_b,fst.st_size-off)",
  "  data=os.pread(fd,to_read,off) if to_read>0 else b''",
  "  eof=(off+len(data))>=fst.st_size",
  "  emit({'ok':True,'dataBase64':base64.b64encode(data).decode('ascii'),'bytesRead':len(data),'totalSize':fst.st_size,'fileIdentity':fid,'eof':eof})",
  " finally: os.close(fd)",
  "emit({'ok':False,'reason':'read_error'})",
].join("\n");

function isSafeRemoteRelPath(relPath: string): boolean {
  if (relPath.length === 0 || relPath.length > 512) return false;
  if (relPath.startsWith("/") || relPath.includes("\\") || relPath.includes("\0")) return false;
  const parts = relPath.split("/");
  if (parts.length === 0) return false;
  for (const seg of parts) {
    if (seg.length === 0 || seg === "." || seg === "..") return false;
  }
  return true;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function buildMinimalHerdrEnv(herdrSession?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, val] of Object.entries(process.env)) {
    if (val !== undefined && ALLOWED_ENV_KEYS.has(key)) {
      env[key] = val;
    }
  }
  if (herdrSession && herdrSession.trim().length > 0) {
    env["HERDR_SESSION"] = herdrSession.trim();
  }
  return env;
}

export function resolveTrustedExecutable(explicitPath: string | undefined, candidates: readonly string[]): string | null {
  if (explicitPath && explicitPath.trim().length > 0) {
    const resolved = path.resolve(explicitPath.trim());
    return existsSync(resolved) ? resolved : null;
  }
  const pathEnv = process.env["PATH"] ?? process.env["Path"] ?? "";
  const dirs = pathEnv.split(path.delimiter).filter((d) => d.trim().length > 0);
  const localAppData = process.env["LOCALAPPDATA"];
  if (localAppData) {
    dirs.unshift(path.join(localAppData, "Programs", "herdr-app"));
    dirs.unshift(path.join(localAppData, "Programs", "herdr-core"));
  }
  for (const dir of dirs) {
    for (const name of candidates) {
      const full = path.join(dir, name);
      if (existsSync(full)) {
        return path.resolve(full);
      }
    }
  }
  return null;
}

function parseAgentStatus(raw: unknown, depth = 0): HerdrAgentStatus | undefined {
  if (raw === "idle" || raw === "working" || raw === "done" || raw === "blocked" || raw === "error") {
    return raw;
  }
  if (depth < 4 && isPlainRecord(raw)) {
    return (
      parseAgentStatus(raw["state"], depth + 1) ??
      parseAgentStatus(raw["status"], depth + 1) ??
      parseAgentStatus(raw["kind"], depth + 1)
    );
  }
  return undefined;
}

function parseStatusMessage(raw: unknown, depth = 0): string | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const candidate =
    typeof raw["msg"] === "string"
      ? raw["msg"]
      : typeof raw["message"] === "string"
        ? raw["message"]
        : undefined;
  if (candidate !== undefined && candidate.trim().length > 0) {
    return candidate.trim();
  }
  if (depth < 4 && isPlainRecord(raw["status"])) {
    return parseStatusMessage(raw["status"], depth + 1);
  }
  return undefined;
}

function parseStatusApp(raw: unknown, depth = 0): string | undefined {
  if (!isPlainRecord(raw)) return undefined;
  if (typeof raw["app"] === "string" && raw["app"].trim().length > 0) {
    return raw["app"].trim();
  }
  if (depth < 4 && isPlainRecord(raw["status"])) {
    return parseStatusApp(raw["status"], depth + 1);
  }
  return undefined;
}

function parseForegroundInfo(raw: unknown): HerdrForegroundInfo | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const program =
    typeof raw["program"] === "string" && raw["program"].trim().length > 0
      ? raw["program"].trim()
      : typeof raw["name"] === "string" && raw["name"].trim().length > 0
        ? raw["name"].trim()
        : undefined;
  const argv = Array.isArray(raw["argv"])
    ? raw["argv"].filter((x): x is string => typeof x === "string")
    : undefined;
  const pid = typeof raw["pid"] === "number" ? raw["pid"] : undefined;
  const cwd = typeof raw["cwd"] === "string" ? raw["cwd"] : undefined;
  if (program === undefined && pid === undefined && cwd === undefined && (!argv || argv.length === 0)) {
    return undefined;
  }
  return {
    ...(program !== undefined ? { program } : {}),
    ...(pid !== undefined ? { pid } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(argv && argv.length > 0 ? { argv } : {}),
  };
}

function parseLabelsRecord(raw: unknown): Record<string, string> | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const labels: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string") labels[k] = v;
  }
  return labels;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function parseMachineFromAddress(address: string): string {
  const slashIdx = address.indexOf("/");
  if (slashIdx > 0) {
    return address.slice(0, slashIdx);
  }
  return "local";
}

export function parseHerdrTerminalInfo(raw: unknown): HerdrTerminalInfo | null {
  if (!isPlainRecord(raw)) return null;
  const address = typeof raw["address"] === "string" ? raw["address"].trim() : "";
  if (address.length === 0) return null;
  const machine =
    typeof raw["machine"] === "string" && raw["machine"].trim().length > 0
      ? raw["machine"].trim()
      : parseMachineFromAddress(address);
  const rawArgv = Array.isArray(raw["argv"])
    ? raw["argv"].filter((x): x is string => typeof x === "string")
    : [];
  const rawLabels = isPlainRecord(raw["labels"]) ? raw["labels"] : {};
  const labels: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawLabels)) {
    if (typeof v === "string") labels[k] = v;
  }
  const status = parseAgentStatus(raw["status"]);
  const statusMessage = parseStatusMessage(raw["status"]);
  const statusApp = parseStatusApp(raw["status"]);
  const agent =
    typeof raw["agent"] === "string" && raw["agent"].trim().length > 0
      ? raw["agent"].trim()
      : statusApp;
  const foreground = parseForegroundInfo(raw["foreground"]);
  const fmRaw = isPlainRecord(raw["first_message"]) ? raw["first_message"] : undefined;
  const firstMessage = fmRaw
    ? {
        ...(typeof fmRaw["sent"] === "boolean" ? { sent: fmRaw["sent"] } : {}),
        ...(typeof fmRaw["reason"] === "string" ? { reason: fmRaw["reason"] } : {}),
      }
    : undefined;

  return {
    address,
    machine,
    ...(typeof raw["name"] === "string" && raw["name"].length > 0 ? { name: raw["name"] } : {}),
    ...(agent !== undefined ? { agent } : {}),
    cwd: typeof raw["cwd"] === "string" ? raw["cwd"] : "",
    argv: rawArgv,
    state: raw["state"] === "finished" ? "finished" : "live",
    ...(status !== undefined ? { status } : {}),
    ...(statusMessage !== undefined ? { statusMessage } : {}),
    ...(typeof raw["status_ms"] === "number" && Number.isFinite(raw["status_ms"])
      ? { statusMs: raw["status_ms"] }
      : {}),
    turn: typeof raw["turn"] === "number" && Number.isFinite(raw["turn"]) ? raw["turn"] : 0,
    ...(typeof raw["title"] === "string" && raw["title"].length > 0 ? { title: raw["title"] } : {}),
    createdMs:
      typeof raw["created_ms"] === "number" && Number.isFinite(raw["created_ms"])
        ? raw["created_ms"]
        : Date.now(),
    ...(typeof raw["finished_ms"] === "number" ? { finishedMs: raw["finished_ms"] } : {}),
    ...(typeof raw["exit_code"] === "number" ? { exitCode: raw["exit_code"] } : {}),
    ...(typeof raw["signal"] === "number" ? { signal: raw["signal"] } : {}),
    ...(typeof raw["keep"] === "boolean" ? { keep: raw["keep"] } : {}),
    ...(typeof raw["template"] === "string" && raw["template"].length > 0
      ? { template: raw["template"] }
      : {}),
    labels,
    ...(foreground !== undefined ? { foreground } : {}),
    ...(firstMessage !== undefined ? { firstMessage } : {}),
  };
}

const parseTerminalInfo = parseHerdrTerminalInfo;

function parseMachines(raw: unknown): HerdrMachineInfo[] {
  if (!Array.isArray(raw)) return [];
  const out: HerdrMachineInfo[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) continue;
    if (typeof item["name"] !== "string" || item["name"].trim().length === 0) continue;
    const coreId =
      typeof item["core_id"] === "string"
        ? item["core_id"]
        : typeof item["id"] === "string"
          ? item["id"]
          : undefined;
    out.push({
      name: item["name"].trim(),
      state: typeof item["state"] === "string" ? item["state"] : "unknown",
      ...(coreId !== undefined ? { coreId } : {}),
    });
  }
  return out;
}

function parseExitReason(raw: unknown): HerdrExitReason {
  if (raw === "exited" || raw === "killed" || raw === "lost" || raw === "restarted") {
    return raw;
  }
  return "unknown";
}

function parseTerminalCandidate(raw: unknown, fallbackAddress?: string): HerdrTerminalInfo | null {
  if (!isPlainRecord(raw)) return null;
  if (nonEmptyString(raw["address"]) !== undefined) {
    return parseTerminalInfo(raw);
  }
  if (fallbackAddress) {
    return parseTerminalInfo({ ...raw, address: fallbackAddress });
  }
  return null;
}

export function parseHerdrEventNotification(method: string, params: unknown): HerdrCoreEvent | null {
  if (!isPlainRecord(params)) return null;
  const eventType = typeof params["type"] === "string" ? params["type"] : method;
  if (eventType === "heartbeat" || eventType === "size") {
    return null;
  }

  const data = isPlainRecord(params["data"]) ? params["data"] : undefined;
  const payload = data ?? params;
  const address =
    nonEmptyString(params["terminal"]) ??
    nonEmptyString(params["address"]) ??
    nonEmptyString(data?.["address"]) ??
    "";

  if (eventType === "snapshot" || eventType === "missed") {
    const rawTerminals = Array.isArray(payload["terminals"])
      ? payload["terminals"]
      : Array.isArray(params["terminals"])
        ? params["terminals"]
        : [];
    const terminals = rawTerminals
      .map(parseTerminalInfo)
      .filter((t): t is HerdrTerminalInfo => t !== null);
    const rawMachines = payload["machines"] !== undefined ? payload["machines"] : params["machines"];
    const machines = parseMachines(rawMachines);
    if (eventType === "snapshot") {
      return {
        type: "snapshot",
        terminals,
        ...(rawMachines !== undefined ? { machines } : {}),
      };
    }
    return {
      type: "missed",
      terminals,
      ...(rawMachines !== undefined ? { machines } : {}),
    };
  }

  if (eventType === "created" || eventType === "terminal.added" || eventType === "added") {
    const candidate = data ?? (isPlainRecord(params["terminal"]) ? params["terminal"] : params);
    const terminal = parseTerminalCandidate(candidate, address || undefined);
    return terminal ? { type: "terminal_added", terminal } : null;
  }

  if (eventType === "restarted" || eventType === "terminal.updated" || eventType === "updated") {
    const candidate = data ?? (isPlainRecord(params["terminal"]) ? params["terminal"] : params);
    const terminal = parseTerminalCandidate(candidate, address || undefined);
    return terminal ? { type: "terminal_updated", terminal } : null;
  }

  if (eventType === "status" || eventType === "terminal.status") {
    if (!address) return null;
    if ("data" in params && params["data"] === null) {
      return { type: "terminal_status", address, status: null };
    }
    const statusSource = data ?? params;
    const status = parseAgentStatus(statusSource);
    if (!status) {
      const isExplicitClear =
        (data !== undefined && "status" in data && data["status"] === null) ||
        (data === undefined && "status" in params && params["status"] === null);
      return isExplicitClear ? { type: "terminal_status", address, status: null } : null;
    }
    const message = parseStatusMessage(statusSource) ?? parseStatusMessage(params);
    const app = parseStatusApp(statusSource) ?? parseStatusApp(params);
    return {
      type: "terminal_status",
      address,
      status,
      ...(message !== undefined ? { message } : {}),
      ...(app !== undefined ? { app } : {}),
    };
  }

  if (eventType === "turn" || eventType === "terminal.turn") {
    const rawTurn = data?.["turn"] ?? params["turn"];
    const turn = typeof rawTurn === "number" && Number.isFinite(rawTurn) ? rawTurn : undefined;
    if (!address || turn === undefined) return null;
    return { type: "terminal_turn", address, turn };
  }

  if (eventType === "title" || eventType === "terminal.title") {
    const title =
      typeof data?.["title"] === "string"
        ? data["title"]
        : typeof params["title"] === "string"
          ? params["title"]
          : undefined;
    if (!address || title === undefined) return null;
    return { type: "terminal_patched", address, title };
  }

  if (eventType === "labels" || eventType === "terminal.labels") {
    const labels = parseLabelsRecord(data?.["labels"] ?? params["labels"]);
    if (!address || !labels) return null;
    return { type: "terminal_patched", address, labels };
  }

  if (eventType === "foreground" || eventType === "terminal.foreground") {
    if (!address) return null;
    const isExplicitClear =
      ("data" in params && params["data"] === null) ||
      (data !== undefined && "foreground" in data && data["foreground"] === null) ||
      (data === undefined && "foreground" in params && params["foreground"] === null);
    if (isExplicitClear) {
      return { type: "terminal_patched", address, foreground: null };
    }
    const foreground = parseForegroundInfo(data ?? params["foreground"]);
    if (!foreground) return null;
    return { type: "terminal_patched", address, foreground };
  }

  if (eventType === "keep" || eventType === "terminal.keep") {
    const keep =
      typeof data?.["keep"] === "boolean"
        ? data["keep"]
        : typeof params["keep"] === "boolean"
          ? params["keep"]
          : undefined;
    if (!address || keep === undefined) return null;
    return { type: "terminal_patched", address, keep };
  }

  if (
    eventType === "finished" ||
    eventType === "exited" ||
    eventType === "terminal.exited" ||
    eventType === "lost"
  ) {
    if (!address) return null;
    const rawReason =
      payload["reason"] ?? params["reason"] ?? (eventType === "lost" ? "lost" : undefined);
    const exitCode =
      typeof payload["exit_code"] === "number"
        ? payload["exit_code"]
        : typeof params["exit_code"] === "number"
          ? params["exit_code"]
          : undefined;
    return {
      type: "terminal_exited",
      address,
      reason: parseExitReason(rawReason),
      ...(exitCode !== undefined ? { exitCode } : {}),
    };
  }

  if (eventType === "removed" || eventType === "terminal.removed") {
    if (!address) return null;
    return { type: "terminal_removed", address };
  }

  if (eventType === "doc" || eventType === "doc.changed") {
    const name =
      typeof payload["name"] === "string"
        ? payload["name"]
        : typeof params["name"] === "string"
          ? params["name"]
          : "";
    const version =
      typeof payload["version"] === "number"
        ? payload["version"]
        : typeof params["version"] === "number"
          ? params["version"]
          : 0;
    const machine =
      typeof payload["machine"] === "string"
        ? payload["machine"]
        : typeof params["machine"] === "string"
          ? params["machine"]
          : undefined;
    if (!name) return null;
    return {
      type: "doc_changed",
      name,
      version,
      ...(machine !== undefined ? { machine } : {}),
    };
  }

  if (eventType === "machine" || eventType === "machines") {
    const rawMachines = payload["machines"] !== undefined ? payload["machines"] : params["machines"];
    return { type: "machine_changed", machines: parseMachines(rawMachines) };
  }

  return null;
}

interface PendingRpcCall {
  readonly id: number;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly onAbort?: () => void;
  readonly signal?: AbortSignal;
}

class JsonRpcChannel {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, PendingRpcCall>();
  private nextId = 1;
  private closed = false;
  private stdoutBuffer = Buffer.alloc(0);
  private stderrTail = "";
  private readonly maxFrameBytes: number;
  private readonly onNotification: ((method: string, params: unknown) => void) | undefined;
  private readonly onClose: (reason: string) => void;

  constructor(params: {
    readonly executable: string;
    readonly args: readonly string[];
    readonly env: NodeJS.ProcessEnv;
    readonly maxFrameBytes: number;
    readonly onNotification?: (method: string, params: unknown) => void;
    readonly onClose: (reason: string) => void;
  }) {
    this.maxFrameBytes = params.maxFrameBytes;
    this.onNotification = params.onNotification;
    this.onClose = params.onClose;

    this.child = spawn(params.executable, [...params.args], {
      env: params.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    this.child.stdout.on("data", (chunk: Buffer) => {
      this.handleStdoutChunk(chunk);
    });
    this.child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      this.stderrTail = (this.stderrTail + text).slice(-MAX_STDERR_BYTES);
    });
    this.child.on("error", (err) => {
      this.terminate(`Process error: ${err.message}`);
    });
    this.child.on("exit", (code, sig) => {
      this.terminate(`Process exited (code=${String(code)}, signal=${String(sig)})`);
    });
  }

  private handleStdoutChunk(chunk: Buffer): void {
    if (this.closed) return;
    if (this.stdoutBuffer.length + chunk.length > this.maxFrameBytes) {
      this.terminate(`JSON-RPC frame exceeded max byte limit (${this.maxFrameBytes}).`);
      return;
    }
    this.stdoutBuffer = Buffer.concat([this.stdoutBuffer, chunk]);

    let newlineIdx = this.stdoutBuffer.indexOf(0x0a);
    while (newlineIdx !== -1) {
      const lineBuf = this.stdoutBuffer.subarray(0, newlineIdx);
      this.stdoutBuffer = this.stdoutBuffer.subarray(newlineIdx + 1);
      const line = lineBuf.toString("utf8").trim();
      if (line.length > 0) {
        this.handleJsonLine(line);
      }
      newlineIdx = this.stdoutBuffer.indexOf(0x0a);
    }
  }

  private handleJsonLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!isPlainRecord(parsed)) return;

    const id = parsed["id"];
    if (typeof id === "number") {
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      clearTimeout(entry.timer);
      if (entry.signal && entry.onAbort) {
        entry.signal.removeEventListener("abort", entry.onAbort);
      }
      if (isPlainRecord(parsed["error"])) {
        const msg =
          typeof parsed["error"]["message"] === "string"
            ? parsed["error"]["message"]
            : "JSON-RPC error";
        entry.reject(new Error(msg));
        return;
      }
      entry.resolve(parsed["result"]);
      return;
    }

    if (typeof parsed["method"] === "string") {
      this.onNotification?.(parsed["method"], parsed["params"]);
    }
  }

  request(
    method: string,
    params: Record<string, unknown> | undefined,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new Error("JSON-RPC channel is closed."));
    }
    if (signal?.aborted) {
      return Promise.reject(new DOMException("Aborted", "AbortError"));
    }

    const id = this.nextId++;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    });
    const encoded = Buffer.from(`${payload}\n`, "utf8");
    if (encoded.length > this.maxFrameBytes) {
      return Promise.reject(
        new Error(`RPC request "${method}" exceeds max frame size (${this.maxFrameBytes} bytes).`),
      );
    }

    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        if (entry.signal && entry.onAbort) {
          entry.signal.removeEventListener("abort", entry.onAbort);
        }
        reject(new Error(`RPC "${method}" timed out after ${timeoutMs}ms (outcome unknown).`));
      }, timeoutMs);

      const onAbort = (): void => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        reject(new DOMException("Aborted", "AbortError"));
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      this.pending.set(id, {
        id,
        resolve,
        reject,
        timer,
        ...(signal ? { signal, onAbort } : {}),
      });

      this.child.stdin.write(encoded, (err) => {
        if (!err) return;
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        if (entry.signal && entry.onAbort) {
          entry.signal.removeEventListener("abort", entry.onAbort);
        }
        reject(new Error(`Failed to dispatch RPC "${method}": ${err.message}`));
      });
    });
  }

  terminate(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      if (entry.signal && entry.onAbort) {
        entry.signal.removeEventListener("abort", entry.onAbort);
      }
      entry.reject(new Error(`RPC channel closed: ${reason}`));
    }
    this.pending.clear();
    try {
      this.child.stdin.end();
    } catch {
    }
    try {
      this.child.kill();
    } catch {
    }
    this.onClose(this.stderrTail ? `${reason} (${this.stderrTail.trim()})` : reason);
  }
}

async function execShortJsonCommand(
  executable: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const child = spawn(executable, [...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (cb: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      cb();
    };

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
      }
      finish(() => reject(new Error(`Command timed out after ${timeoutMs}ms.`)));
    }, timeoutMs);

    const onAbort = (): void => {
      try {
        child.kill();
      } catch {
      }
      finish(() => reject(new DOMException("Aborted", "AbortError")));
    };

    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < 256 * 1024) {
        stdout += chunk.toString("utf8");
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_STDERR_BYTES) {
        stderr += chunk.toString("utf8");
      }
    });
    child.on("error", (err) => finish(() => reject(err)));
    child.on("exit", (code) => {
      finish(() => resolve({ exitCode: code ?? 1, stdout, stderr }));
    });
  });
}

export interface HcConnectBackendOptions {
  readonly hcExecutable?: string;
  readonly herdrSession?: string;
  readonly fastTimeoutMs?: number;
  readonly longTimeoutMs?: number;
  readonly maxFrameBytes?: number;
}

export class HcConnectBackend implements HerdrCoreBackend {
  private readonly fastTimeoutMs: number;
  private readonly longTimeoutMs: number;
  private readonly maxFrameBytes: number;
  private readonly hcExecutable: string | undefined;
  private readonly herdrSession: string | undefined;

  private fastChannel: JsonRpcChannel | null = null;
  private longChannel: JsonRpcChannel | null = null;
  private eventChannel: JsonRpcChannel | null = null;
  private helloInfo: HerdrCoreHelloInfo | null = null;
  private connectionGeneration = 0;

  private readonly eventListeners = new Set<(event: HerdrCoreEvent) => void>();
  private readonly disconnectListeners = new Set<(reason: string) => void>();

  constructor(options: HcConnectBackendOptions = {}) {
    this.hcExecutable = options.hcExecutable;
    this.herdrSession = options.herdrSession;
    this.fastTimeoutMs = options.fastTimeoutMs ?? DEFAULT_FAST_RPC_TIMEOUT_MS;
    this.longTimeoutMs = options.longTimeoutMs ?? DEFAULT_LONG_RPC_TIMEOUT_MS;
    this.maxFrameBytes = options.maxFrameBytes ?? DEFAULT_RPC_MAX_FRAME_BYTES;
  }

  isConnected(): boolean {
    return (
      this.helloInfo !== null &&
      this.fastChannel !== null &&
      this.longChannel !== null &&
      this.eventChannel !== null
    );
  }

  getHelloInfo(): HerdrCoreHelloInfo | null {
    return this.helloInfo;
  }

  subscribeEvents(listener: (event: HerdrCoreEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  onDisconnected(listener: (reason: string) => void): () => void {
    this.disconnectListeners.add(listener);
    return () => {
      this.disconnectListeners.delete(listener);
    };
  }

  private emitCoreEvent(event: HerdrCoreEvent): void {
    for (const listener of this.eventListeners) {
      try {
        listener(event);
      } catch {
      }
    }
  }

  private revokeGeneration(gen: number, reason: string): void {
    if (this.connectionGeneration !== gen) return;
    this.connectionGeneration++;
    const fast = this.fastChannel;
    const long = this.longChannel;
    const ev = this.eventChannel;
    this.fastChannel = null;
    this.longChannel = null;
    this.eventChannel = null;
    const wasConnected = this.helloInfo !== null;
    this.helloInfo = null;
    fast?.terminate(reason);
    long?.terminate(reason);
    ev?.terminate(reason);
    if (wasConnected) {
      for (const listener of this.disconnectListeners) {
        try {
          listener(reason);
        } catch {
        }
      }
    }
  }

  private async probeRunningCore(
    executable: string,
    env: NodeJS.ProcessEnv,
    signal?: AbortSignal,
  ): Promise<{ readonly running: boolean; readonly coreId?: string }> {
    const args = this.herdrSession
      ? ["--session", this.herdrSession, "server", "status", "--json"]
      : ["server", "status", "--json"];
    const res = await execShortJsonCommand(executable, args, env, 5_000, signal);
    if (res.exitCode !== 0) {
      return { running: false };
    }
    try {
      const parsed: unknown = JSON.parse(res.stdout.trim());
      if (!isPlainRecord(parsed)) return { running: false };
      if (parsed["running"] === false || parsed["state"] === "stopped" || parsed["status"] === "stopped") {
        return { running: false };
      }
      const coreObj = isPlainRecord(parsed["core"]) ? parsed["core"] : parsed;
      const coreId =
        typeof coreObj["id"] === "string" && coreObj["id"].trim().length > 0
          ? coreObj["id"].trim()
          : undefined;
      const hasPositiveEvidence =
        parsed["running"] === true ||
        parsed["state"] === "running" ||
        parsed["status"] === "running" ||
        coreId !== undefined ||
        (typeof parsed["pid"] === "number" && parsed["pid"] > 0);
      if (!hasPositiveEvidence) {
        return { running: false };
      }
      return { running: true, ...(coreId !== undefined ? { coreId } : {}) };
    } catch {
      return { running: false };
    }
  }

  private async validateHello(channel: JsonRpcChannel, signal?: AbortSignal): Promise<HerdrCoreHelloInfo> {
    const res = await channel.request("hello", {}, this.fastTimeoutMs, signal);
    if (!isPlainRecord(res)) {
      throw new Error("Invalid hello response from herdr-core.");
    }
    const generation = typeof res["generation"] === "number" ? res["generation"] : 0;
    if (generation !== 1) {
      throw new Error(`Unsupported herdr-core protocol generation: ${generation}.`);
    }
    if (res["framed"] !== false) {
      throw new Error("Expected explicit framed=false NDJSON channel from hc connect.");
    }
    const coreObj = isPlainRecord(res["core"]) ? res["core"] : res;
    const coreId =
      typeof coreObj["id"] === "string" && coreObj["id"].trim().length > 0
        ? coreObj["id"].trim()
        : "";
    if (!coreId) {
      throw new Error("herdr-core hello response missing core.id.");
    }
    const methods = Array.isArray(res["methods"])
      ? res["methods"].filter((m): m is string => typeof m === "string")
      : [];
    if (methods.length === 0) {
      throw new Error("herdr-core hello response missing advertised RPC methods.");
    }
    const methodSet = new Set(methods);
    for (const req of REQUIRED_CORE_METHODS) {
      if (!methodSet.has(req)) {
        throw new Error(`herdr-core missing required RPC method "${req}".`);
      }
    }
    return {
      generation,
      coreId,
      ...(typeof coreObj["name"] === "string" ? { coreName: coreObj["name"] } : {}),
      ...(typeof res["version"] === "string" ? { version: res["version"] } : {}),
      framed: false,
      methods,
    };
  }

  async connect(signal?: AbortSignal): Promise<HerdrCoreHelloInfo | null> {
    if (this.isConnected()) {
      return this.helloInfo;
    }
    const executable = resolveTrustedExecutable(this.hcExecutable, ["hc.exe", "hc"]);
    if (!executable) {
      return null;
    }
    const env = buildMinimalHerdrEnv(this.herdrSession);
    const probe = await this.probeRunningCore(executable, env, signal);
    if (!probe.running) {
      return null;
    }

    this.revokeGeneration(this.connectionGeneration, "superseded");
    const gen = ++this.connectionGeneration;
    const connectArgs = this.herdrSession
      ? ["--session", this.herdrSession, "connect"]
      : ["connect"];

    let subscribing = true;
    const bufferedNotifications: Array<{ readonly method: string; readonly params: unknown }> = [];

    const fast = new JsonRpcChannel({
      executable,
      args: connectArgs,
      env,
      maxFrameBytes: this.maxFrameBytes,
      onClose: (reason) => this.revokeGeneration(gen, `fast:${reason}`),
    });
    const long = new JsonRpcChannel({
      executable,
      args: connectArgs,
      env,
      maxFrameBytes: this.maxFrameBytes,
      onClose: (reason) => this.revokeGeneration(gen, `long:${reason}`),
    });
    const ev = new JsonRpcChannel({
      executable,
      args: connectArgs,
      env,
      maxFrameBytes: this.maxFrameBytes,
      onNotification: (method, params) => {
        if (this.connectionGeneration !== gen) return;
        if (subscribing) {
          bufferedNotifications.push({ method, params });
          return;
        }
        this.handleEventNotification(method, params);
      },
      onClose: (reason) => this.revokeGeneration(gen, `events:${reason}`),
    });

    this.fastChannel = fast;
    this.longChannel = long;
    this.eventChannel = ev;

    try {
      const [hFast, hLong, hEv] = await Promise.all([
        this.validateHello(fast, signal),
        this.validateHello(long, signal),
        this.validateHello(ev, signal),
      ]);
      if (hFast.coreId !== hLong.coreId || hFast.coreId !== hEv.coreId) {
        throw new Error("Channels connected to different herdr-core instances.");
      }
      if (probe.coreId && hFast.coreId !== probe.coreId) {
        throw new Error("Connected core.id does not match pre-flight status core.id.");
      }
      const subRes = await ev.request("events.subscribe", {}, this.fastTimeoutMs, signal);
      if (this.connectionGeneration !== gen) {
        fast.terminate("stale_generation");
        long.terminate("stale_generation");
        ev.terminate("stale_generation");
        return null;
      }
      this.helloInfo = hFast;
      const subSeq =
        isPlainRecord(subRes) && typeof subRes["seq"] === "number" && Number.isFinite(subRes["seq"])
          ? subRes["seq"]
          : null;
      if (isPlainRecord(subRes) && Array.isArray(subRes["terminals"])) {
        const subTerminals = subRes["terminals"]
          .map(parseTerminalInfo)
          .filter((t): t is HerdrTerminalInfo => t !== null);
        this.emitCoreEvent({ type: "snapshot", terminals: subTerminals });
      }
      subscribing = false;
      for (const item of bufferedNotifications) {
        if (this.connectionGeneration !== gen) break;
        if (
          subSeq !== null &&
          isPlainRecord(item.params) &&
          typeof item.params["seq"] === "number" &&
          item.params["seq"] <= subSeq
        ) {
          continue;
        }
        this.handleEventNotification(item.method, item.params);
      }
      bufferedNotifications.length = 0;
      return hFast;
    } catch (error) {
      fast.terminate("connect_failed");
      long.terminate("connect_failed");
      ev.terminate("connect_failed");
      this.revokeGeneration(gen, error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    this.revokeGeneration(this.connectionGeneration, "disconnect");
  }

  private handleEventNotification(method: string, params: unknown): void {
    const event = parseHerdrEventNotification(method, params);
    if (event) {
      this.emitCoreEvent(event);
    }
  }

  private requireChannel(kind: "fast" | "long"): JsonRpcChannel {
    const ch = kind === "fast" ? this.fastChannel : this.longChannel;
    if (!ch || !this.helloInfo) {
      throw new Error("herdr-core is not connected.");
    }
    return ch;
  }

  async listTerminals(
    options?: { readonly all?: boolean },
    signal?: AbortSignal,
  ): Promise<{ readonly terminals: readonly HerdrTerminalInfo[]; readonly machines: readonly HerdrMachineInfo[] }> {
    const ch = this.requireChannel("fast");
    const res = await ch.request(
      "terminal.list",
      { ...(options?.all ? { all: true } : {}) },
      this.fastTimeoutMs,
      signal,
    );
    if (!isPlainRecord(res)) return { terminals: [], machines: [] };
    const terminals = Array.isArray(res["terminals"])
      ? res["terminals"].map(parseTerminalInfo).filter((t): t is HerdrTerminalInfo => t !== null)
      : [];
    const machines = parseMachines(res["machines"]);
    return { terminals, machines };
  }

  async getTerminal(terminal: string, signal?: AbortSignal): Promise<HerdrTerminalInfo | null> {
    const ch = this.requireChannel("fast");
    let res: unknown;
    try {
      res = await ch.request("terminal.get", { terminal }, this.fastTimeoutMs, signal);
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      if (/\bterminal\b[^\n]*\bnot found\b|no such terminal|unknown terminal/i.test(message)) {
        return null;
      }
      throw error;
    }
    if (res === null || res === undefined) {
      return null;
    }
    const parsed = parseTerminalInfo(res);
    if (!parsed) {
      throw new Error(`Invalid terminal.get response for "${terminal}".`);
    }
    return parsed;
  }

  async listTemplates(signal?: AbortSignal): Promise<readonly HerdrTemplateInfo[]> {
    const ch = this.requireChannel("fast");
    const res = await ch.request("templates.list", {}, this.fastTimeoutMs, signal);
    const arr = Array.isArray(res)
      ? res
      : isPlainRecord(res) && Array.isArray(res["templates"])
        ? res["templates"]
        : [];
    const out: HerdrTemplateInfo[] = [];
    for (const item of arr) {
      if (!isPlainRecord(item) || typeof item["name"] !== "string") continue;
      const tpl: HerdrTemplateInfo = {
        name: item["name"],
        ...(typeof item["description"] === "string" ? { description: item["description"] } : {}),
        ...(typeof item["command"] === "string" ? { command: item["command"] } : {}),
      };
      out.push({ ...tpl, digest: computeTemplateDigest(tpl) });
    }
    return out;
  }

  async getDoc(
    name: string,
    options?: { readonly on?: string },
    signal?: AbortSignal,
  ): Promise<HerdrDocResult | null> {
    const ch = this.requireChannel("fast");
    try {
      const res = await ch.request(
        "doc.get",
        { name, ...(options?.on && options.on !== "local" ? { on: options.on } : {}) },
        this.fastTimeoutMs,
        signal,
      );
      if (!isPlainRecord(res)) return null;
      const data =
        "value" in res ? res["value"] : (res["data"] ?? res["content"] ?? res["doc"] ?? res);
      return {
        name,
        version: typeof res["version"] === "number" ? res["version"] : 0,
        machine: options?.on ?? "local",
        data,
      };
    } catch {
      return null;
    }
  }

  async readScreen(terminal: string, signal?: AbortSignal): Promise<HerdrReadScreenResult> {
    const ch = this.requireChannel("fast");
    const res = await ch.request(
      "terminal.read",
      { terminal, lines: 0 },
      this.fastTimeoutMs,
      signal,
    );
    if (!isPlainRecord(res) || typeof res["text"] !== "string") {
      throw new Error("Invalid terminal.read response: missing text field.");
    }
    const cleaned = stripAnsiAndControlChars(res["text"]);
    return {
      address: typeof res["address"] === "string" ? res["address"] : terminal,
      text: cleaned,
      screenFingerprint: computeScreenFingerprint(cleaned),
      complete: res["complete"] !== false,
      ...(typeof res["how"] === "string" ? { how: res["how"] } : {}),
      ...(typeof res["why"] === "string" ? { why: res["why"] } : {}),
    };
  }

  async runTerminal(params: HerdrRunParams, signal?: AbortSignal): Promise<HerdrRunResult> {
    const ch = this.requireChannel("long");
    const argv =
      params.templateTask !== undefined
        ? [...params.argv, params.templateTask]
        : [...params.argv];
    const res = await ch.request(
      "terminal.run",
      {
        argv,
        ...(params.cwd ? { cwd: params.cwd } : {}),
        ...(params.name ? { name: params.name } : {}),
        ...(params.on && params.on !== "local" ? { on: params.on } : {}),
        ...(params.labels ? { labels: params.labels } : {}),
      },
      this.longTimeoutMs,
      signal,
    );
    if (!isPlainRecord(res)) {
      throw new Error("Invalid terminal.run response.");
    }
    const terminal = parseTerminalInfo(res["terminal"] ?? res);
    const address =
      typeof res["address"] === "string" ? res["address"] : (terminal?.address ?? "");
    if (!address) {
      throw new Error("terminal.run response missing terminal address.");
    }
    const fmRaw = isPlainRecord(res["first_message"]) ? res["first_message"] : undefined;
    return {
      address,
      ...(terminal ? { terminal } : {}),
      ...(fmRaw
        ? {
            firstMessage: {
              ...(typeof fmRaw["sent"] === "boolean" ? { sent: fmRaw["sent"] } : {}),
              ...(typeof fmRaw["reason"] === "string" ? { reason: fmRaw["reason"] } : {}),
            },
          }
        : {}),
    };
  }

  async labelTerminal(
    terminal: string,
    labels: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ): Promise<void> {
    const ch = this.requireChannel("fast");
    await ch.request("terminal.label", { terminal, labels }, this.fastTimeoutMs, signal);
  }

  async sendTerminal(params: HerdrSendParams, signal?: AbortSignal): Promise<HerdrSendResult> {
    const ch = this.requireChannel("long");
    const res = await ch.request(
      "terminal.send",
      {
        terminal: params.terminal,
        text: params.text,
        force: params.force,
        ...(params.waitMs !== undefined ? { wait_ms: params.waitMs } : {}),
      },
      this.longTimeoutMs,
      signal,
    );
    if (isPlainRecord(res)) {
      return {
        sent: res["sent"] !== false,
        ...(typeof res["reason"] === "string" ? { reason: res["reason"] } : {}),
      };
    }
    return { sent: true };
  }

  async keysTerminal(terminal: string, keys: readonly string[], signal?: AbortSignal): Promise<void> {
    const ch = this.requireChannel("fast");
    await ch.request("terminal.keys", { terminal, keys: [...keys] }, this.fastTimeoutMs, signal);
  }

  async interruptTerminal(terminal: string, signal?: AbortSignal): Promise<void> {
    const ch = this.requireChannel("fast");
    await ch.request("terminal.interrupt", { terminal }, this.fastTimeoutMs, signal);
  }

  async putFile(params: HerdrPutParams, signal?: AbortSignal): Promise<HerdrPutResult> {
    const ch = this.requireChannel("long");
    const res = await ch.request(
      "terminal.put",
      {
        terminal: params.terminal,
        name: params.filename,
        data: params.dataBase64,
      },
      this.longTimeoutMs,
      signal,
    );
    if (!isPlainRecord(res) || typeof res["path"] !== "string") {
      throw new Error("Invalid terminal.put response.");
    }
    return {
      path: res["path"],
      bytes: typeof res["bytes"] === "number" ? res["bytes"] : Buffer.from(params.dataBase64, "base64").length,
    };
  }

  async killTerminal(terminal: string, signal?: AbortSignal): Promise<void> {
    const ch = this.requireChannel("fast");
    await ch.request("terminal.kill", { terminal }, this.fastTimeoutMs, signal);
  }

  async rmTerminal(terminal: string, signal?: AbortSignal): Promise<void> {
    const ch = this.requireChannel("fast");
    await ch.request("terminal.rm", { terminal }, this.fastTimeoutMs, signal);
  }

  private async runRemoteTranscriptProbe(
    machine: string,
    probeArgs: readonly string[],
    signal?: AbortSignal,
  ): Promise<Record<string, unknown> | null> {
    if (!machine || machine === "local") return null;
    if (!this.helloInfo?.methods.includes("machine.exec")) {
      return null;
    }
    const ch = this.requireChannel("long");
    const res = await ch.request(
      "machine.exec",
      {
        on: machine,
        argv: ["python3", "-I", "-c", REMOTE_TRANSCRIPT_PROBE_PYTHON, ...probeArgs],
        timeout: REMOTE_PROBE_TIMEOUT_SEC,
      },
      REMOTE_PROBE_RPC_TIMEOUT_MS,
      signal,
    );
    if (!isPlainRecord(res)) return null;
    if (res["timed_out"] === true || res["truncated"] === true || res["code"] !== 0) {
      return null;
    }
    if (typeof res["stdout"] !== "string" || res["stdout"].length === 0) {
      return null;
    }
    const decoded = Buffer.from(res["stdout"], "base64").toString("utf8").trim();
    if (!decoded) return null;
    const parsed: unknown = JSON.parse(decoded);
    return isPlainRecord(parsed) ? parsed : null;
  }

  async scanRemoteTranscripts(
    params: {
      readonly machine: string;
      readonly agent: "claude-code" | "codex" | "antigravity";
    },
    signal?: AbortSignal,
  ): Promise<HerdrRemoteTranscriptScanResult> {
    try {
      const payload = await this.runRemoteTranscriptProbe(
        params.machine,
        ["scan", params.agent],
        signal,
      );
      if (!payload) {
        return { ok: false, reason: "unavailable" };
      }
      if (payload["ok"] !== true) {
        const reason = payload["reason"];
        if (
          reason === "unsupported_platform" ||
          reason === "missing_home" ||
          reason === "unavailable"
        ) {
          return { ok: false, reason };
        }
        return { ok: false, reason: "read_error" };
      }
      const rawCandidates = Array.isArray(payload["candidates"]) ? payload["candidates"] : [];
      const candidates: HerdrRemoteTranscriptCandidate[] = [];
      for (const item of rawCandidates) {
        if (!isPlainRecord(item)) continue;
        const rootIndex = typeof item["rootIndex"] === "number" ? item["rootIndex"] : -1;
        const relPath = typeof item["relPath"] === "string" ? item["relPath"] : "";
        const fileIdentity = typeof item["fileIdentity"] === "string" ? item["fileIdentity"] : "";
        const mtimeMs = typeof item["mtimeMs"] === "number" ? item["mtimeMs"] : 0;
        const birthtimeMs = typeof item["birthtimeMs"] === "number" ? item["birthtimeMs"] : mtimeMs;
        const size = typeof item["size"] === "number" ? item["size"] : 0;
        if (
          rootIndex < 0 ||
          !isSafeRemoteRelPath(relPath) ||
          !REMOTE_FILE_IDENTITY_PATTERN.test(fileIdentity)
        ) {
          continue;
        }
        const headLines = Array.isArray(item["headLines"])
          ? item["headLines"].filter((l): l is string => typeof l === "string")
          : [];
        const rawSummary = isPlainRecord(item["agySummary"]) ? item["agySummary"] : undefined;
        const agySummary = rawSummary
          ? {
              workspacePaths: Array.isArray(rawSummary["workspacePaths"])
                ? rawSummary["workspacePaths"].filter((p): p is string => typeof p === "string")
                : [],
              isSubagent: rawSummary["isSubagent"] === true,
              hasNonSubagentEvidence: rawSummary["hasNonSubagentEvidence"] === true,
            }
          : undefined;
        candidates.push({
          rootIndex,
          relPath,
          fileIdentity,
          mtimeMs,
          birthtimeMs,
          size,
          headLines,
          ...(item["firstLineTruncated"] === true ? { firstLineTruncated: true } : {}),
          ...(agySummary ? { agySummary } : {}),
        });
      }
      return {
        ok: true,
        candidates,
        truncated: payload["truncated"] === true,
      };
    } catch {
      return { ok: false, reason: "unavailable" };
    }
  }

  async readRemoteTranscriptChunk(
    params: {
      readonly machine: string;
      readonly agent: "claude-code" | "codex" | "antigravity";
      readonly rootIndex: number;
      readonly relPath: string;
      readonly expectedFileIdentity: string;
      readonly offset: number;
      readonly maxBytes: number;
    },
    signal?: AbortSignal,
  ): Promise<HerdrRemoteTranscriptReadResult> {
    if (
      !Number.isInteger(params.rootIndex) ||
      params.rootIndex < 0 ||
      !isSafeRemoteRelPath(params.relPath) ||
      !REMOTE_FILE_IDENTITY_PATTERN.test(params.expectedFileIdentity) ||
      !Number.isInteger(params.offset) ||
      params.offset < 0 ||
      !Number.isInteger(params.maxBytes) ||
      params.maxBytes <= 0
    ) {
      return { ok: false, reason: "read_error" };
    }
    const clampedMaxBytes = Math.min(params.maxBytes, REMOTE_PROBE_MAX_CHUNK_BYTES);
    try {
      const payload = await this.runRemoteTranscriptProbe(
        params.machine,
        [
          "read",
          params.agent,
          String(params.rootIndex),
          params.relPath,
          params.expectedFileIdentity,
          String(params.offset),
          String(clampedMaxBytes),
        ],
        signal,
      );
      if (!payload) {
        return { ok: false, reason: "unavailable" };
      }
      if (payload["ok"] !== true) {
        const reason = payload["reason"];
        if (
          reason === "identity_mismatch" ||
          reason === "too_large" ||
          reason === "unsupported_platform" ||
          reason === "missing_home" ||
          reason === "unavailable"
        ) {
          return { ok: false, reason };
        }
        return { ok: false, reason: "read_error" };
      }
      if (
        typeof payload["dataBase64"] !== "string" ||
        typeof payload["bytesRead"] !== "number" ||
        typeof payload["totalSize"] !== "number" ||
        typeof payload["fileIdentity"] !== "string"
      ) {
        return { ok: false, reason: "read_error" };
      }
      return {
        ok: true,
        dataBase64: payload["dataBase64"],
        bytesRead: payload["bytesRead"],
        totalSize: payload["totalSize"],
        fileIdentity: payload["fileIdentity"],
        eof: payload["eof"] === true,
      };
    } catch {
      return { ok: false, reason: "unavailable" };
    }
  }
}
