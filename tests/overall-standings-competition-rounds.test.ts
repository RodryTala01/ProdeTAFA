import {beforeEach,afterEach,describe,it,expect} from 'vitest';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,readdirSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {handleStandings} from '../worker/standings';

let db:DatabaseSync;

function env(){
 const DB={prepare(sql:string){
   let args:any[]=[];
   return {
     bind(...values:any[]){args=values;return this;},
     async first(){return db.prepare(sql).get(...args)??null;},
     async all(){return {results:db.prepare(sql).all(...args)};},
     async run(){return db.prepare(sql).run(...args);}
   };
 }};
 return {DB:DB as unknown as D1Database};
}

function submit(user:string,round:number,points:number,base:number,extra:number){
 const matchId=round*10+1;
 const pred=db.prepare("INSERT INTO predictions(user_id,match_id,predicted_home_score,predicted_away_score) VALUES (?,?,1,0) RETURNING id")
   .get(user,matchId) as {id:number};
 db.prepare("INSERT INTO round_submissions(round_id,user_id,first_submitted_at,last_submitted_at) VALUES (?,?,datetime('now'),datetime('now'))").run(round,user);
 db.prepare("INSERT INTO prediction_scores(prediction_id,result_type,base_points,extra_points,total_points,calculated_at) VALUES (?,?,?,?,?,datetime('now'))")
   .run(pred.id,base===3?'FULL':base===1?'PARTIAL':'ERROR',base,extra,points);
}

async function readOverall(user='U1'){
 const response=await handleStandings(new Request('http://local/api/standings/overall',{headers:{cookie:'prode_session='+user}}),env());
 expect(response?.status).toBe(200);
 return response!.json() as Promise<any>;
}

beforeEach(()=>{
 db=new DatabaseSync(':memory:');
 for(const migration of readdirSync('migrations').filter(s=>s.endsWith('.sql')).sort())
   db.exec(readFileSync('migrations/'+migration,'utf8'));
 for(const user of ['U1','U2']){
   db.prepare("INSERT INTO users(id,full_name,phone_normalized,password_hash,role) VALUES (?,?,?,'hash','participant')").run(user,user,user);
   db.prepare("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES (?,?,?,'2099-01-01')").run(user,user,createHash('sha256').update(user).digest('hex'));
 }
 for(const [id,name,category] of [[1,'Fecha 1 Copas','COPA'],[2,'Fecha 1 Liga','LIGA'],[3,'Fecha 2 Copas','COPA']] as const){
   db.prepare("INSERT INTO rounds(id,name,category,status) VALUES (?,?,?,'open')").run(id,name,category);
   db.prepare("INSERT INTO matches(id,round_id,provider,provider_fixture_id,home_team_name,away_team_name,kickoff_at) VALUES (?,?,'test',?,'Local','Visitante','2098-12-10T12:00:00Z')").run(id*10+1,id,String(id));
 }
 // Normal source: each participant submits official predictions in its own Prode round.
 submit('U1',1,4,3,1);submit('U1',2,1,1,0);submit('U1',3,3,3,0);
 submit('U2',1,1,1,0);submit('U2',2,3,3,0);
 db.exec("UPDATE rounds SET status='finished',finished_at=datetime('now') WHERE id IN (1,2)");
});

afterEach(()=>db.close());

describe('Tabla general: suma única por Fecha del Prode',()=>{
 it('acumula Copas + Liga cerradas y no incorpora jornadas publicadas aún abiertas',async()=>{
   const result=await readOverall();
   expect(result.finishedRounds).toBe(2);
   expect(result.standings.map((r:any)=>[r.userId,r.points,r.roundsPlayed,r.averagePoints])).toEqual([
     ['U1',5,2,2.5],['U2',4,2,2],
   ]);
   expect(result.standings[0]).toMatchObject({fulls:1,partials:1,extras:1});
   expect(result.recentRounds.map((r:any)=>[r.name,r.points])).toEqual([
     ['Fecha 1 Liga',1],['Fecha 1 Copas',4]
   ]);
 });
 it('no duplica los puntos cuando una fecha alimenta simultáneamente varias competencias',async()=>{
   db.exec(`INSERT INTO tafa_seasons(id,season_number,name,status) VALUES(1,32,'T32','active');
     INSERT INTO competitions(id,season_id,code,canonical_name,display_name,family)
       VALUES(1,1,'COPA_DUOS','Copa Dúos','Copa Dúos','CUP'),(2,1,'COPA_A','Copa A','Copa A','CUP');
     INSERT INTO competition_stages(id,competition_id,code,name,stage_type,sequence)
       VALUES(1,1,'GRUPOS','Supervivencia','SURVIVAL_TABLE',1),(2,2,'GRUPOS','Grupos','ACCUMULATIVE_GROUPS',1);
     INSERT INTO competition_round_links(competition_id,stage_id,round_id,sequence,purpose)
       VALUES(1,1,1,1,'NORMAL'),(2,2,1,1,'NORMAL');`);
   const result=await readOverall();
   expect(result.standings.find((r:any)=>r.userId==='U1')).toMatchObject({points:5,roundsPlayed:2});
 });
 it('no cambia la tabla general si se consulta repetidamente',async()=>{
   const initial=await readOverall();
   const again=await readOverall();
   expect(again.standings).toEqual(initial.standings);
 });
});
