import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {readFileSync} from 'node:fs';
import {describe,it,expect} from 'vitest';
import {GroupTable} from '../src/ParticipantCompetitions';

const season={seasonNumber:32,members:[],stages:[],qualifiers:[]};
describe('Copa Dúos — filas de eliminados',()=>{
 it('marks uppercase ELIMINATED in the participant table and distinguishes proposed eliminations',()=>{
  const html=renderToStaticMarkup(createElement(GroupTable,{
    s:season as any,user:'not-playing',proposedIds:[2],rows:[
     {entryId:1,displayName:'Dúo 1',members:[],decision:'ELIMINATED',totalPoints:7},
     {entryId:2,displayName:'Dúo 2',members:[],totalPoints:8},
     {entryId:3,displayName:'Dúo 3',members:[],decision:'ACTIVE',totalPoints:11},
    ],
  }));
  expect(html).toContain('data-phase-decision="eliminated"');
  expect(html).toContain('data-phase-decision="proposed"');
  expect(html).toContain('Eliminado');
  expect(html).toContain('Eliminación propuesta (sin confirmar)');
  expect(html).toContain('Continúa');
 });
 it('highlights confirmed eliminations in both admin and public screens',()=>{
  const admin=readFileSync('src/DuoTable.tsx','utf8');
  const adminCss=readFileSync('src/cup-ab.css','utf8');
  const publicCss=readFileSync('src/participant-competitions.css','utf8');
  expect(admin).toContain('duos-row--eliminated');
  expect(admin).toContain('duos-row--at-risk');
  expect(adminCss).toContain('.duos-row--eliminated');
  expect(publicCss).toContain('[data-phase-decision=eliminated]');
 });
});
