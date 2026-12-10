import {schedulingRoundError} from './competition-scheduling';
import type { Env } from './index';

type SessionUser = { id: string; role: 'admin' | 'participant'; is_active: number };
const SESSION_COOKIE = 'prode_session';
const encoder = new TextEncoder();

function json(data: unknown, init: ResponseInit = {}) {
  const headers = new Headers(init.headers);
  headers.set('content-type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(data), { ...init, headers });
}
function error(message: string, status = 400) { return json({ error: message }, { status }); }
function readCookie(request: Request, name: string) {
  const header = request.headers.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const [rawName, ...rawValue] = part.trim().split('=');
    if (rawName === name) return decodeURIComponent(rawValue.join('='));
  }
  return null;
}
function bytesToHex(bytes: Uint8Array) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}
async function sha256(value: string) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return bytesToHex(new Uint8Array(digest));
}
async function sessionUser(request: Request, env: Env): Promise<SessionUser | null> {
  const token = readCookie(request, SESSION_COOKIE);
  if (!token) return null;
  const row = await env.DB.prepare(
    `SELECT u.id,u.role,u.is_active FROM sessions s JOIN users u ON u.id=s.user_id
     WHERE s.token_hash=? AND julianday(s.expires_at)>julianday('now') AND u.is_active=1 LIMIT 1`,
  ).bind(await sha256(token)).first<SessionUser>();
  return row ?? null;
}

async function stageInfo(env: Env, stageId: number) {
  return env.DB.prepare(
    `SELECT cs.id,cs.competition_id,cs.stage_type,cs.status,c.code AS competition_code,c.status AS competition_status,s.status AS season_status
     FROM competition_stages cs
     JOIN competitions c ON c.id=cs.competition_id
     JOIN tafa_seasons s ON s.id=c.season_id
     WHERE cs.id=? LIMIT 1`,
  ).bind(stageId).first<{
    id: number; competition_id: number; stage_type: string; status: string;
    competition_code: string; competition_status:string; season_status: string;
  }>();
}

async function readSegments(env: Env, stageId: number) {
  const rows = await env.DB.prepare(
    `SELECT crl.id AS round_link_id,crl.round_id,crl.sequence AS round_sequence,r.name AS round_name,
            crs.id AS segment_id,crs.code,crs.name,crs.sequence AS segment_sequence,
            crsm.match_id,crsm.sequence AS match_sequence,
            m.home_team_name,m.away_team_name,m.kickoff_at
     FROM competition_round_links crl
     JOIN rounds r ON r.id=crl.round_id
     LEFT JOIN competition_round_segments crs ON crs.round_link_id=crl.id
     LEFT JOIN competition_round_segment_matches crsm ON crsm.segment_id=crs.id
     LEFT JOIN matches m ON m.id=crsm.match_id
     WHERE crl.stage_id=? AND crl.purpose='NORMAL'
     ORDER BY crl.sequence,crs.sequence,crsm.sequence`,
  ).bind(stageId).all<{
    round_link_id: number; round_id: number; round_sequence: number; round_name: string;
    segment_id: number | null; code: string | null; name: string | null; segment_sequence: number | null;
    match_id: number | null; match_sequence: number | null; home_team_name: string | null;
    away_team_name: string | null; kickoff_at: string | null;
  }>();

  const bySegment = new Map<number, {
    id: number; code: string; name: string; sequence: number; globalMiniDay: number;
    roundLinkId: number; roundId: number; roundName: string;
    matches: Array<{ matchId: number; sequence: number; home: string; away: string; kickoffAt: string }>;
  }>();

  for (const row of rows.results ?? []) {
    if (row.segment_id == null || row.code == null || row.name == null || row.segment_sequence == null) continue;
    const segmentId = Number(row.segment_id);
    let segment = bySegment.get(segmentId);
    if (!segment) {
      segment = {
        id: segmentId,
        code: row.code,
        name: row.name,
        sequence: Number(row.segment_sequence),
        globalMiniDay: (Number(row.round_sequence)-1)*3+Number(row.segment_sequence),
        roundLinkId: Number(row.round_link_id),
        roundId: Number(row.round_id),
        roundName: row.round_name,
        matches: [],
      };
      bySegment.set(segmentId, segment);
    }
    if (row.match_id != null && row.match_sequence != null && row.kickoff_at != null) {
      segment.matches.push({
        matchId: Number(row.match_id), sequence: Number(row.match_sequence),
        home: row.home_team_name ?? '', away: row.away_team_name ?? '', kickoffAt: row.kickoff_at,
      });
    }
  }
  return Array.from(bySegment.values()).sort((a, b) => a.globalMiniDay - b.globalMiniDay);
}

async function configureSegments(env: Env, user: SessionUser, stageId: number) {
  const stage = await stageInfo(env, stageId);
  if (!stage) return error('Etapa no encontrada', 404);
  if (stage.competition_code !== 'COPA_TOTAL') return error('Esta acción corresponde únicamente a Copa Total', 409);
  if (stage.stage_type !== 'ROUND_ROBIN_GROUPS') return error('La etapa de Copa Total debe ser de grupos con enfrentamientos', 409);
  if (stage.status === 'finished' || stage.status === 'archived') return error('La etapa ya está cerrada', 409);
  if(['finished','archived'].includes(stage.competition_status))return error('La Copa está cerrada',409);
  if (stage.season_status === 'finished' || stage.season_status === 'archived') return error('La temporada ya está cerrada', 409);

  const linksResult = await env.DB.prepare(
    `SELECT crl.id,crl.round_id,crl.sequence,r.name
     FROM competition_round_links crl JOIN rounds r ON r.id=crl.round_id
     WHERE crl.stage_id=? AND crl.purpose='NORMAL'
     ORDER BY crl.sequence`,
  ).bind(stageId).all<{ id: number; round_id: number; sequence: number; name: string }>();
  const links = linksResult.results ?? [];
  if (links.length < 1 || links.length > 2) return error('Vinculá una o dos Fechas para programar progresivamente Copa Total', 409);
  if(links.some(link=>![1,2].includes(Number(link.sequence))))return error('Revisá el orden de las dos Fechas de Copa Total',409);
  const pending=[];
  for(const link of links){
    const existing=await env.DB.prepare(`SELECT COUNT(DISTINCT seg.id) AS segments,COUNT(sm.match_id) AS matches
      FROM competition_round_segments seg LEFT JOIN competition_round_segment_matches sm ON sm.segment_id=seg.id WHERE seg.round_link_id=?`)
      .bind(link.id).first<{segments:number;matches:number}>();
    if(existing?.segments){
      if(existing.segments!==3||existing.matches!==12)return error('La Fecha tiene segmentos incompletos y requiere revisión; no se regeneraron',409);
      continue; // Frozen mini-dates remain intact, even after the first Fecha finishes.
    }
    const blocked=await schedulingRoundError(env.DB,link.round_id);if(blocked)return error(blocked,409);
    pending.push(link);
  }
  if(!pending.length)return error('Las mini-fechas ya están asignadas. No se regeneraron segmentos existentes.',409);
  const planned=await env.DB.prepare('SELECT id,slot_key,round_link_id,score_a,score_b,winner_entry_id FROM competition_encounters WHERE stage_id=? AND segment_id IS NULL').bind(stageId).all<{id:number;slot_key:string;round_link_id:number|null;score_a:number|null;score_b:number|null;winner_entry_id:number|null}>();
  if((planned.results??[]).some(e=>e.round_link_id!==null||e.score_a!==null||e.score_b!==null||e.winner_entry_id!==null||!/-M([1-6])-\d+$/.test(e.slot_key)))return error('Hay cruces sin segmento que requieren revisión antes de programarlos.',409);
  const matchIdsByLink = new Map<number, number[]>();
  for (const link of pending) {
    const matches = await env.DB.prepare(
      `SELECT id FROM matches WHERE round_id=? ORDER BY kickoff_at,id`,
    ).bind(link.round_id).all<{ id: number }>();
    const ids = (matches.results ?? []).map((row) => Number(row.id));
    if (ids.length !== 12) return error(`${link.name} debe tener exactamente 12 partidos antes de crear sus segmentos`, 409);
    matchIdsByLink.set(Number(link.id), ids);
  }

  const statements:D1PreparedStatement[]=[];
  const frozen:unknown[]=[];
  pending.forEach(link=>{
    const ids=matchIdsByLink.get(Number(link.id))!;
    for(let local=1;local<=3;local++){
      const mini=(Number(link.sequence)-1)*3+local;
      statements.push(env.DB.prepare('INSERT INTO competition_round_segments(round_link_id,code,name,sequence) VALUES (?,?,?,?)').bind(link.id,`MINI_${mini}`,`Mini fecha ${mini}`,local));
      const matchIds=ids.slice((local-1)*4,local*4);
      matchIds.forEach((id,i)=>statements.push(env.DB.prepare(`INSERT INTO competition_round_segment_matches(segment_id,match_id,sequence)
        VALUES ((SELECT id FROM competition_round_segments WHERE round_link_id=? AND code=?),?,?)`).bind(link.id,`MINI_${mini}`,id,i+1)));
      for(const encounter of planned.results??[]){
        if(Number(encounter.slot_key.match(/-M([1-6])-\d+$/)?.[1])!==mini)continue;
        statements.push(env.DB.prepare('UPDATE competition_encounters SET round_link_id=?,segment_id=(SELECT id FROM competition_round_segments WHERE round_link_id=? AND code=?) WHERE id=? AND round_link_id IS NULL AND segment_id IS NULL').bind(link.id,link.id,`MINI_${mini}`,encounter.id));
      }
      frozen.push({roundLinkId:link.id,miniDay:mini,matchIds});
    }
  });
  statements.push(env.DB.prepare(`INSERT INTO audit_log(actor_user_id,action,entity_type,entity_id,after_json) VALUES (?,'competition.total_segments_configured','competition_stage',?,?)`).bind(user.id,String(stageId),JSON.stringify(frozen)));
  await env.DB.batch(statements);
  const payload = await readSegments(env, stageId);
  return json({ ok: true, stageId, segments: payload });
}


type RecoveryEncounter = { id:number; slot_key:string; round_link_id:number|null; segment_id:number|null };

async function recoveryPlan(env:Env,stageId:number,roundId:number,sequence:number) {
  if(!Number.isInteger(roundId)||roundId<=0||![1,2].includes(sequence))throw new Error('Seleccioná una Fecha válida y su orden (1 o 2).');
  const stage=await stageInfo(env,stageId);
  if(!stage||stage.competition_code!=='COPA_TOTAL'||stage.stage_type!=='ROUND_ROBIN_GROUPS')throw new Error('Etapa de grupos de Copa Total no encontrada.');
  if([stage.status,stage.competition_status,stage.season_status].some(s=>['finished','archived'].includes(s)))throw new Error('La competición o temporada ya está cerrada.');
  const round=await env.DB.prepare("SELECT id,name,category,status FROM rounds WHERE id=?").bind(roundId).first<{id:number;name:string;category:string;status:string}>();
  if(!round||round.category!=='COPA')throw new Error('Seleccioná una Fecha de Copas existente.');
  const matches=(await env.DB.prepare("SELECT id,result_finalized_at,is_void FROM matches WHERE round_id=? ORDER BY kickoff_at,id").bind(roundId).all<{id:number;result_finalized_at:string|null;is_void:number}>()).results??[];
  if(matches.length!==12)throw new Error('La Fecha debe tener exactamente 12 partidos reales.');
  const finalized=matches.filter(m=>m.result_finalized_at!==null||Number(m.is_void)===1).length;
  if(finalized!==12)throw new Error('No se puede recuperar una Fecha con resultados pendientes ('+finalized+'/12 finalizados).');
  const links=(await env.DB.prepare("SELECT id,round_id,sequence FROM competition_round_links WHERE stage_id=? AND purpose='NORMAL' ORDER BY sequence").bind(stageId).all<{id:number;round_id:number;sequence:number}>()).results??[];
  if(links.length>2)throw new Error('Hay más de dos Fechas vinculadas a los grupos de Copa Total.');
  const target=links.find(l=>Number(l.sequence)===sequence);
  if(target&&Number(target.round_id)!==roundId)throw new Error('Ese orden ya pertenece a otra Fecha. No se reemplazó nada.');
  if(links.some(l=>Number(l.round_id)===roundId&&Number(l.sequence)!==sequence))throw new Error('La Fecha ya está vinculada con otro orden.');
  const snapshot=await env.DB.prepare("SELECT id FROM competition_results WHERE competition_id=? LIMIT 1").bind(stage.competition_id).first();
  if(snapshot)throw new Error('Copa Total ya tiene resultados finales confirmados; se requiere revisión manual.');
  const fixtures=(await env.DB.prepare("SELECT id,slot_key,round_link_id,segment_id FROM competition_encounters WHERE stage_id=?").bind(stageId).all<RecoveryEncounter>()).results??[];
  if(!fixtures.length)throw new Error('El fixture de grupos no existe. No es seguro reconstruir enfrentamientos después de jugar.');
  const firstMini=sequence===1?1:4;
  const relevant=fixtures.filter(e=>{const m=e.slot_key.match(/-M([1-6])-\d+$/);return m&&Number(m[1])>=firstMini&&Number(m[1])<firstMini+3;});
  if(!relevant.length)throw new Error('No hay enfrentamientos de las tres mini-fechas que se intentan recuperar.');
  if(relevant.some(e=>e.round_link_id!==null&&Number(e.round_link_id)!==Number(target?.id)))throw new Error('Hay enfrentamientos ya asignados a otra Fecha.');
  const segments=target?(await env.DB.prepare("SELECT id,code,sequence FROM competition_round_segments WHERE round_link_id=? ORDER BY sequence").bind(target.id).all<{id:number;code:string;sequence:number}>()).results??[]:[];
  if(segments.length!==0&&segments.length!==3)throw new Error('La Fecha tiene segmentos parciales; no se modificaron.');
  let savedMatchCount=0;
  if(segments.length===3){
    const mapping=(await env.DB.prepare("SELECT seg.id AS segmentId,seg.code,sm.match_id AS matchId FROM competition_round_segments seg LEFT JOIN competition_round_segment_matches sm ON sm.segment_id=seg.id WHERE seg.round_link_id=? ORDER BY seg.sequence,sm.sequence").bind(target!.id).all<{segmentId:number;code:string;matchId:number|null}>()).results??[];
    savedMatchCount=mapping.filter(m=>m.matchId!==null).length;
    if(savedMatchCount!==12||new Set(mapping.map(m=>m.matchId)).size!==12||mapping.some(m=>m.matchId!==null&&!matches.some(match=>match.id===m.matchId))||segments.some((s,i)=>s.code!=='MINI_'+(firstMini+i)||Number(s.sequence)!==i+1||mapping.filter(m=>m.segmentId===s.id&&m.matchId!==null).length!==4))throw new Error('La asignación de partidos existente no coincide con la Fecha. Se conservó sin cambios.');
  }
  const mapped=relevant.filter(e=>e.segment_id!==null);
  if(mapped.some(e=>{const mini=Number(e.slot_key.match(/-M([1-6])-\d+$/)?.[1]);return !segments.some(s=>s.id===e.segment_id&&s.code==='MINI_'+mini);}))throw new Error('Un enfrentamiento tiene una mini-fecha incorrecta.');
  const complete=Boolean(target&&segments.length===3&&mapped.length===relevant.length&&relevant.every(e=>e.round_link_id===target.id));
  return {stageId,roundId,sequence,roundName:round.name,roundStatus:round.status,matchIds:matches.map(m=>Number(m.id)),finalizedCount:finalized,
    existingLinkId:target?.id??null,segmentCount:segments.length,savedMatchCount,encounterCount:relevant.length,assignedEncounters:mapped.length,
    wouldCreateLink:!target,wouldCreateSegments:segments.length===0,alreadyComplete:complete,firstMini};
}

async function recoverPlayedTotal(request:Request,env:Env,user:SessionUser,stageId:number) {
 const url=new URL(request.url);
 const body=request.method==='POST'?await request.json().catch(()=>null) as {roundId?:number;sequence?:number;matchIds?:number[];confirm?:boolean}|null:null;
 const roundId=Number(body?.roundId??url.searchParams.get('roundId'));
 const sequence=Number(body?.sequence??url.searchParams.get('sequence'));
 let plan:Awaited<ReturnType<typeof recoveryPlan>>;
 try{plan=await recoveryPlan(env,stageId,roundId,sequence);}catch(e){return error((e as Error).message,409);}
 if(request.method==='GET')return json({ok:true,preview:true,...plan});
 if(!body?.confirm||!Array.isArray(body.matchIds)||JSON.stringify(body.matchIds)!==JSON.stringify(plan.matchIds))return error('Volvé a revisar la vista previa: los partidos pudieron cambiar.',409);
 if(plan.alreadyComplete)return json({ok:true,alreadyComplete:true,stageId,roundId});
 const statements:D1PreparedStatement[]=[];
 if(plan.wouldCreateLink)statements.push(env.DB.prepare("INSERT INTO competition_round_links(competition_id,stage_id,round_id,sequence,purpose,label) SELECT competition_id,id,?,?,'NORMAL','Recuperación de Fecha jugada' FROM competition_stages WHERE id=?").bind(roundId,sequence,stageId));
 const linkSql="(SELECT id FROM competition_round_links WHERE stage_id=? AND round_id=? AND sequence=? AND purpose='NORMAL' LIMIT 1)";
 for(let local=1;local<=3;local++){
   const mini=plan.firstMini+local-1,code='MINI_'+mini;
   if(plan.wouldCreateSegments){
     statements.push(env.DB.prepare("INSERT INTO competition_round_segments(round_link_id,code,name,sequence) VALUES ("+linkSql+",?,?,?)").bind(stageId,roundId,sequence,code,'Mini fecha '+mini,local));
     plan.matchIds.slice((local-1)*4,local*4).forEach((id,i)=>statements.push(env.DB.prepare("INSERT INTO competition_round_segment_matches(segment_id,match_id,sequence) SELECT seg.id,?,? FROM competition_round_segments seg WHERE seg.round_link_id="+linkSql+" AND seg.code=?").bind(id,i+1,stageId,roundId,sequence,code)));
   }
   statements.push(env.DB.prepare("UPDATE competition_encounters SET round_link_id="+linkSql+", segment_id=(SELECT seg.id FROM competition_round_segments seg WHERE seg.round_link_id="+linkSql+" AND seg.code=?) WHERE stage_id=? AND slot_key LIKE ? AND segment_id IS NULL AND (round_link_id IS NULL OR round_link_id="+linkSql+")").bind(stageId,roundId,sequence,stageId,roundId,sequence,code,stageId,'%-M'+mini+'-%',stageId,roundId,sequence));
 }
 statements.push(env.DB.prepare("INSERT INTO audit_log(actor_user_id,action,entity_type,entity_id,after_json) VALUES (?,'competition.total_played_round_recovered','competition_stage',?,?)").bind(user.id,String(stageId),JSON.stringify({roundId,sequence,matchIds:plan.matchIds,previousLinkId:plan.existingLinkId,previousSegmentCount:plan.segmentCount,previousAssignedEncounters:plan.assignedEncounters})));
 try{await env.DB.batch(statements);}catch(e){return error('No se pudo completar la recuperación; se conservaron los datos existentes.',409);}
 return json({ok:true,stageId,roundId,sequence,segments:await readSegments(env,stageId)});
}

export async function handleCompetitionTotalSegments(request: Request, env: Env): Promise<Response | null> {
  const pathname = new URL(request.url).pathname;
  const recoverMatch = pathname.match(/^\/api\/admin\/competition-engine\/stages\/(\d+)\/total\/recover-played-round$/);
  if (recoverMatch) {
    const user = await sessionUser(request, env);
    if (!user) return error('No autorizado', 401);
    if (user.role !== 'admin') return error('Acceso de administrador requerido', 403);
    if (!['GET','POST'].includes(request.method)) return error('Método no permitido', 405);
    return recoverPlayedTotal(request, env, user, Number(recoverMatch[1]));
  }
  const adminMatch = pathname.match(/^\/api\/admin\/competition-engine\/stages\/(\d+)\/total\/segments$/);
  if (adminMatch) {
    const user = await sessionUser(request, env);
    if (!user) return error('No autorizado', 401);
    if (user.role !== 'admin') return error('Acceso de administrador requerido', 403);
    if (request.method === 'POST') return configureSegments(env, user, Number(adminMatch[1]));
    if (request.method === 'GET') return json({ segments: await readSegments(env, Number(adminMatch[1])) });
    return error('Método no permitido', 405);
  }
  return null;
}
