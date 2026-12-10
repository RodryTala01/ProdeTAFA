import {useEffect,useState} from 'react';
import {cupApi} from './cup-ab-api';
type Stage={code:string;segmentCount:number;id:number;competitionId:number;name:string;type:string;competitionName:string;seasonNumber:number};
type Link={segmentCount?:number;id:number;competitionId:number;stageId:number;purpose:string;competitionName:string;stageName:string;sequence:number};
type Encounter={id:number;stageId:number;slot:string;roundLinkId:number|null;roundId:number|null;nameA:string|null;nameB:string|null};
type Data={stages:Stage[];links:Link[];encounters:Encounter[];lockedReason:string|null;correctionRequired?:boolean;audit?:{round:{name:string;status:string;matchCount:number;finalizedCount:number}|null;predictions:{officialCount:number;scoredCount:number}|null;warnings:string[]}};
type Round={id:number;name:string;status:string};
const base='/api/admin/competition-engine';
async function readLinks(roundId:number):Promise<Data>{
 const data=await cupApi<Data>(`${base}/scheduling/rounds/${roundId}`);
 if(!data||!Array.isArray(data.stages)||!Array.isArray(data.links)||!Array.isArray(data.encounters))throw new Error('No pudimos cargar las vinculaciones de competencias. Reintentá.');
 return data;
}
export default function RoundCompetitionLinks({roundId,rounds}:{roundId:number;rounds:Round[]}){
 const [data,setData]=useState<Data|null>(null),[stage,setStage]=useState(''),[error,setError]=useState(''),[busy,setBusy]=useState(false),[correctionReason,setCorrectionReason]=useState('');
 const load=async()=>setData(await readLinks(roundId));
 useEffect(()=>{let live=true;readLinks(roundId).then(d=>{if(live)setData(d);}).catch(e=>{if(live)setError(e.message);});return()=>{live=false;};},[roundId]);
 async function run(action:()=>Promise<unknown>){setBusy(true);setError('');try{await action();await load();}catch(e){setError((e as Error).message);}finally{setBusy(false);}}
 const locked=busy||Boolean(data?.lockedReason)||(Boolean(data?.correctionRequired)&&correctionReason.trim().length<8);
 return <section className="card form-stack" aria-label="Competencias vinculadas a la Fecha">
  <h2>Competencias vinculadas</h2>
  <p>Elegí las fases que se juegan en esta Fecha. La misma Fecha puede usarse en otra competición. En eliminatorias podés asignar todos los cruces o sólo algunos.</p>
  {error&&<p role="alert">{error}</p>}
  {!data&&!error&&<p role="status">Cargando competencias…</p>}
  {data?.lockedReason&&<p role="status">{data.lockedReason}</p>}
  {data?.correctionRequired&&<section className="form-stack" aria-label="Corrección de vinculaciones publicadas">
    <p role="status"><strong>Fecha publicada o iniciada.</strong> Podés corregir las competencias y fases vinculadas sin cambiar los 12 partidos ni los pronósticos. Indicá un motivo para registrar la corrección. Los cruces con resultados deportivos confirmados permanecerán protegidos.</p>
    <label className="field">Motivo de la corrección
      <textarea rows={2} maxLength={300} value={correctionReason} onChange={event=>setCorrectionReason(event.target.value)} placeholder="Ej.: Se vinculó por error la fase de Copa B en lugar de Copa A." />
    </label>
    <small>Obligatorio: entre 8 y 300 caracteres. Se conserva en el registro de auditoría.</small>
  </section>}
  {data?.audit&&<section aria-label="Revisión de imputación de competencias">
    <h3>Revisión de la Fecha</h3>
    <p>{data.audit.round?.name??'Fecha'} · Partidos: {data.audit.round?.matchCount??0}/12 · Resultados definitivos: {data.audit.round?.finalizedCount??0}/12 · Pronósticos oficiales: {data.audit.predictions?.officialCount??0} · Puntajes calculados: {data.audit.predictions?.scoredCount??0}.</p>
    {data.audit.warnings.length?data.audit.warnings.map((w,i)=><p role="alert" key={i}>{w}</p>):<p>Sin inconsistencias detectadas en los vínculos existentes. Esto no confirma que todas las competencias esperadas estén vinculadas.</p>}
    <p>Competencias vinculadas: {data.links.filter(l=>l.purpose==='NORMAL').map(l=>l.competitionName).join(', ')||'ninguna'}. Revisá también las que debían jugarse y todavía no figuran.</p>
  </section>}
  {data&&<>
   <label className="field">Competencia y fase
    <select value={stage} disabled={locked} onChange={e=>setStage(e.target.value)}>
     <option value="">Elegir fase</option>
     {data.stages.map(s=><option key={s.id} value={s.id}>T{s.seasonNumber} · {s.competitionName} · {s.name}</option>)}
    </select>
   </label>
   <button type="button" className="button button--secondary" disabled={locked||!stage||data.links.some(l=>l.stageId===Number(stage)&&l.purpose==='NORMAL')} onClick={()=>void run(async()=>{
    const chosen=data.stages.find(s=>s.id===Number(stage));if(!chosen)return;
    await cupApi(`${base}/competitions/${chosen.competitionId}/rounds`,'POST',{stageId:chosen.id,roundId,correctionReason:correctionReason.trim()});
   })}>Vincular fase</button>
   {!data.stages.length&&<p>No hay fases disponibles. Crealas desde Admin → Competiciones; no necesitan una Fecha.</p>}
   {!data.links.length&&<p>Esta Fecha todavía no tiene competencias vinculadas.</p>}
   {data.links.map(link=><LinkEditor key={link.id} link={link} encounters={data.encounters.filter(e=>e.stageId===link.stageId)} totalGroups={data.stages.some(s=>s.id===link.stageId&&s.code==='COPA_TOTAL'&&s.type==='ROUND_ROBIN_GROUPS')} segmentsReady={link.segmentCount===3} knockout={data.stages.some(s=>s.id===link.stageId&&s.type==='KNOCKOUT')} rounds={rounds.filter(r=>r.id!==roundId)} correctionReason={correctionReason.trim()} locked={locked||link.purpose!=='NORMAL'} run={run}/>)}
  </>}
 </section>;
}
function LinkEditor({link,encounters,totalGroups,segmentsReady,knockout,rounds,correctionReason,locked,run}:{link:Link;encounters:Encounter[];totalGroups:boolean;segmentsReady:boolean;knockout:boolean;rounds:Round[];correctionReason:string;locked:boolean;run:(action:()=>Promise<unknown>)=>Promise<void>}){
 const [chosen,setChosen]=useState<number[]>(()=>encounters.filter(e=>e.roundLinkId===link.id).map(e=>e.id));
 const [destination,setDestination]=useState(''),[confirm,setConfirm]=useState(false);
 const assigned=encounters.filter(e=>e.roundLinkId===link.id).map(e=>e.id).join(',');
 useEffect(()=>setChosen(assigned?assigned.split(',').map(Number):[]),[assigned]);
 return <section className="form-stack" style={{borderTop:'1px solid var(--border)',paddingTop:'var(--space-3)'}}>
  <h3>{link.competitionName} · {link.stageName}</h3>
  <small>Fecha de fase {link.sequence}{link.purpose!=='NORMAL'?' · Desempate':''}</small>
  {totalGroups&&<div><p>La primera Fecha habilita F1–F3. Podés jugarla antes de vincular la segunda, que habilita F4–F6. Cada mini-fecha usa cuatro partidos.</p><button type="button" className="button button--secondary" disabled={locked||segmentsReady} onClick={()=>void run(()=>cupApi(`${base}/stages/${link.stageId}/total/segments`,'POST',{}))}>{segmentsReady?'Partidos asignados a las mini-fechas':'Asignar partidos a las mini-fechas'}</button></div>}
  {knockout&&<>
   {!encounters.length&&<p>La fase está vinculada. Los cruces se pueden configurar sin Fecha desde Competiciones y asignar aquí después.</p>}
   {encounters.map(e=><label className="checkbox-row" key={e.id}>
    <input type="checkbox" checked={chosen.includes(e.id)} disabled={locked||(e.roundLinkId!==null&&e.roundLinkId!==link.id)} onChange={event=>setChosen(ids=>event.target.checked?[...ids,e.id]:ids.filter(id=>id!==e.id))}/>
    {e.slot} · {e.nameA??'Por definir'} vs {e.nameB??'Pase directo / por definir'}{e.roundLinkId!==null&&e.roundLinkId!==link.id?' · Asignado a otra Fecha':''}
   </label>)}
   {encounters.length>0&&<button type="button" className="button button--secondary" disabled={locked} onClick={()=>void run(()=>cupApi(`${base}/scheduling/links/${link.id}`,'PUT',{encounterIds:chosen,correctionReason}))}>Guardar enfrentamientos vinculados</button>}
  </>}
  {!locked&&<details><summary>Editar vinculación</summary>
   <label className="field">Mover la fase y sus cruces a otra Fecha
    <select value={destination} onChange={e=>setDestination(e.target.value)}><option value="">Elegir Fecha de destino</option>{rounds.map(r=><option value={r.id} key={r.id}>{r.name} · {r.status==='draft'?'Borrador':r.status==='open'?'Publicada':'Cerrada'}</option>)}</select>
   </label>
   <button type="button" className="button button--secondary" disabled={!destination} onClick={()=>void run(()=>cupApi(`${base}/scheduling/links/${link.id}`,'PATCH',{roundId:Number(destination),correctionReason}))}>Mover vinculación</button>
   {!confirm?<button type="button" className="button button--ghost" onClick={()=>setConfirm(true)}>Desvincular fase</button>:<div><p>Se conservarán los cruces y el sorteo, sin Fecha asignada.</p><button type="button" className="button button--secondary" onClick={()=>void run(()=>cupApi(`${base}/scheduling/links/${link.id}`,'DELETE',{correctionReason}))}>Confirmar desvinculación</button><button type="button" className="button button--ghost" onClick={()=>setConfirm(false)}>Cancelar</button></div>}
  </details>}
 </section>;
}
