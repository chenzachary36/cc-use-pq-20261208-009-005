import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,readdir,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {makeRoll,overview,renderTile,canonicalMarks,summarizeEvidence,versions} from '../mill/pattern.js';
import {openRecords,receipt} from '../mill/submissions.js';
import {analyzePixels} from '../workbench/tools/histogram.js';

const index = makeRoll({count:8});
const rough = index.tiles[1];
const mark = {tile:rough.id,kind:rough.witnesses[0].kind,x:rough.witnesses[0].x,y:rough.witnesses[0].y};
const request = (id='request-1',marks=[mark],group='groupA') =>
  ({roll:index.id,class:group,student:'groupA',request:id,marks});

test('public roll tiles expose dimensions but no solution witnesses and are deterministic',()=>{
  const info = overview(index);
  assert.equal(info.id,'plain-8');
  assert.equal(info.tiles.length,8);
  assert.equal(new Set(info.tiles.map(item=>item.id)).size,8);
  assert.ok(!JSON.stringify(info).includes('witness'));
  assert.ok(info.tiles.every(tile=>Number.isInteger(tile.width)&&Number.isInteger(tile.height)));
  assert.deepEqual(overview(makeRoll()),info);
  assert.deepEqual(versions,['plain','twill','dense']);
  assert.notDeepEqual(overview(makeRoll({version:'twill'})),info);
  assert.throws(()=>makeRoll({version:'missing'}),/图版/);
  assert.throws(()=>makeRoll({count:1}),/数量/);
  assert.throws(()=>makeRoll({count:37}),/数量/);
  assert.throws(()=>makeRoll({count:4.5}),/数量/);
});

test('generated image bytes have declared lengths, reproducible weaving and actual defect pixels',()=>{
  const clean = renderTile(index,index.tiles[0].id);
  const stained = renderTile(index,index.tiles[2].id);
  const broken = renderTile(index,rough.id);
  const knot = index.tiles[3];
  const knotted = renderTile(index,knot.id);
  assert.equal(clean.length,index.tiles[0].width*index.tiles[0].height);
  assert.equal(broken.length,rough.width*rough.height);
  assert.deepEqual(renderTile(index,rough.id),broken);
  assert.equal(broken[rough.width*mark.y+mark.x],32);
  assert.equal(knotted[knot.witnesses[0].y*knot.width+knot.witnesses[0].x],236);
  assert.ok(stained.some(value=>value<78));
  assert.ok(clean.every(value=>value>80&&value<140));
  assert.throws(()=>renderTile(index,'missing'),/图块/);
});

test('mark coordinates are raw, bounded, typed and deduplicated by identity',()=>{
  const value = canonicalMarks(index,[{...mark,displayX:2,untrusted:'value'}]);
  assert.deepEqual(value,[mark]);
  assert.notEqual(value[0],mark);
  assert.deepEqual(canonicalMarks(index,[]),[]);
  assert.throws(()=>canonicalMarks(index,[mark,{...mark}]),/重复/);
  assert.throws(()=>canonicalMarks(index,[{...mark,x:rough.width}]),/范围/);
  assert.throws(()=>canonicalMarks(index,[{...mark,y:-1}]),/范围/);
  assert.throws(()=>canonicalMarks(index,[{...mark,x:1.5}]),/范围/);
  assert.throws(()=>canonicalMarks(index,[{...mark,kind:'other'}]),/分类/);
  assert.throws(()=>canonicalMarks(index,[{...mark,tile:'absent'}]),/范围/);
  assert.throws(()=>canonicalMarks(index,[null]),/无效/);
  assert.throws(()=>canonicalMarks(index,null),/数量/);
  assert.throws(()=>canonicalMarks(index,Array(121).fill(mark)),/数量/);
});

test('evidence is matched once by class and coordinate, extras do not consume witnesses',()=>{
  const result = summarizeEvidence(index,[
    {...mark,kind:'stain'},
    {...mark,x:mark.x+1},
    {...mark,x:mark.x+2},
    {tile:index.tiles[0].id,kind:'break',x:1,y:1},
  ]);
  const count = index.tiles.flatMap(item=>item.witnesses).length;
  assert.deepEqual(result,{marked:4,matched:1,extra:3,missed:count-1});
  assert.deepEqual(summarizeEvidence(index,[]),{marked:0,matched:0,extra:0,missed:count});
  assert.equal(summarizeEvidence(index,[{...mark,x:mark.x+80}]).matched,0);
});

test('analysis reports exact histogram and extreme pixels without deciding labels',()=>{
  const pixels = Uint8Array.from([0,0,15,16,30,32,220,255]);
  const outcome = analyzePixels(pixels,4,2,45);
  assert.equal(outcome.mean,71);
  assert.equal(outcome.histogram.length,16);
  assert.equal(outcome.histogram.reduce((sum,value)=>sum+value,0),8);
  assert.equal(outcome.histogram[0],3);
  assert.equal(outcome.histogram[1],2);
  assert.equal(outcome.histogram[2],1);
  assert.equal(outcome.histogram[13],1);
  assert.equal(outcome.histogram[15],1);
  assert.equal(outcome.flagged,6);
  assert.equal(outcome.rows[0].start,0);
  assert.equal(outcome.rows[0].end,2);
  assert.equal(outcome.rows[0].extreme,6);
  assert.equal(analyzePixels(Uint8Array.of(100),1,1,1).flagged,0);
  assert.throws(()=>analyzePixels(pixels,3,3,45),/无法分析/);
  assert.throws(()=>analyzePixels(pixels,4,2,111),/阈值/);
});

test('real fabric analysis distinguishes clean and visible flawed swatches',()=>{
  const clean = index.tiles[0];
  const quiet = analyzePixels(renderTile(index,clean.id),clean.width,clean.height,45);
  const broken = analyzePixels(renderTile(index,rough.id),rough.width,rough.height,45);
  assert.equal(quiet.flagged,0);
  assert.ok(broken.flagged>300);
  assert.ok(broken.rows.length>2);
  assert.ok(broken.rows.some(item=>item.extreme>0));
  assert.ok(broken.rows.some(item=>item.extreme===0));
  assert.equal(broken.rows.reduce((sum,item)=>sum+item.extreme,0),broken.flagged);
  assert.equal(broken.rows.at(-1).end,rough.height);
});

test('concurrent resubmission is idempotent and different contents conflict',async()=>{
  const store = await openRecords(null,index);
  const [first,second] = await Promise.all([store.submit(request()),store.submit(request())]);
  assert.deepEqual(first,second);
  assert.equal(first.accuracy.matched,1);
  assert.deepEqual(receipt(first),{id:'groupA.request-1',roll:index.id,revision:1,state:'submitted',marked:1});
  await assert.rejects(store.submit(request('request-1',[])),/请求编号/);
  assert.throws(()=>store.submit({...request(),roll:'different'}),/版本/);
  assert.throws(()=>store.submit({...request(),student:''}),/学生编号/);
  assert.throws(()=>store.submit({...request(),request:'x/y'}),/请求编号/);
  assert.throws(()=>store.submit({...request(),class:''}),/班级编号/);
  await assert.rejects(store.submit(request('request-1',[mark],'groupB')),/其他班级/);
  const copy = store.get(first.id);
  copy.marks[0].x=0;
  assert.equal(store.get(first.id).marks[0].x,mark.x);
  const page = store.list('groupA');
  assert.equal(page.items.length,1);
  assert.equal(page.next,null);
  assert.equal(page.items[0].marked,1);
  assert.equal(page.items[0].class,'groupA');
  assert.ok(!Object.hasOwn(page.items[0],'marks'));
  assert.deepEqual(store.list('groupA','accepted').items,[]);
  assert.equal(store.list('groupA','submitted').items.length,1);
  assert.equal(store.list('groupB').items.length,0);
  assert.deepEqual(store.summary('groupA'),{class:'groupA',total:1,
    states:{submitted:1,accepted:0,'needs-work':0},
    classes:[{class:'groupA',total:1,states:{submitted:1,accepted:0,'needs-work':0}}]});
  assert.throws(()=>store.list('groupA','wrong'),/复核状态/);
  assert.throws(()=>store.list('bad class!'),/班级编号/);
  assert.throws(()=>store.get('missing'),/找不到/);
});

test('paging keeps class scope, survives concurrent decisions and never repeats or skips',async()=>{
  const store = await openRecords(null,index);
  const ids = [];
  for (let i = 1; i <= 7; i++) ids.push((await store.submit(request('page-'+i))).id);
  for (let i = 1; i <= 3; i++) await store.submit(request('other-'+i,[mark],'groupB'));
  await store.review(ids[1],{revision:1,decision:'accepted',note:'合格'});
  const first = store.list('groupA',null,null,3,'new');
  assert.deepEqual(first.items.map(item => item.id),[ids[6],ids[5],ids[4]]);
  assert.ok(first.next);
  assert.equal(first.hasMore,true);
  await store.review(ids[4],{revision:1,decision:'needs-work',note:'重做'});
  const second = store.list('groupA',null,first.next,3,'new');
  assert.deepEqual(second.items.map(item => item.id),[ids[3],ids[2],ids[1]]);
  assert.ok(second.next);
  const third = store.list('groupA',null,second.next,3,'new');
  assert.deepEqual(third.items.map(item => item.id),[ids[0]]);
  assert.equal(third.next,null);
  const everything = [...first.items,...second.items,...third.items].map(item => item.id);
  assert.equal(new Set(everything).size,everything.length);
  assert.ok(everything.every(id => !id.startsWith('groupB.')));
  assert.equal(everything.length,7);
  const older = store.list('groupA',null,null,10,'old');
  assert.deepEqual(older.items.map(item => item.id),ids);
  assert.deepEqual(store.list('groupA','accepted',null,10).items.map(item => item.id),[ids[1]]);
  assert.deepEqual(store.list('groupA','needs-work',null,10).items.map(item => item.id),[ids[4]]);
  assert.throws(()=>store.list('groupB',null,first.next,3,'new'),/范围不一致/);
  assert.throws(()=>store.list('groupA','submitted',first.next,3,'new'),/范围不一致/);
  assert.throws(()=>store.list('groupA',null,'not-a-cursor',3,'new'),/翻页位置/);
  assert.throws(()=>store.list('groupA',null,null,0,'new'),/数量/);
  assert.throws(()=>store.list('groupA',null,null,51,'new'),/数量/);
  assert.throws(()=>store.list('groupA',null,null,3,'sideways'),/方向/);
});

test('summary counts every class and narrows without leaking names',async()=>{
  const store = await openRecords(null,index);
  for (let i = 0; i < 4; i++) await store.submit(request('summary-a-'+i));
  for (let i = 0; i < 2; i++) await store.submit(request('summary-b-'+i,[mark],'groupB'));
  const first = store.get('groupA.summary-a-1');
  await store.review(first.id,{revision:1,decision:'accepted',note:'合格'});
  const all = store.summary();
  assert.equal(all.class,null);
  assert.equal(all.total,6);
  assert.deepEqual(all.states,{submitted:5,accepted:1,'needs-work':0});
  assert.deepEqual(all.classes.map(entry => entry.class),['groupA','groupB']);
  assert.equal(all.classes[0].total,4);
  const one = store.summary('groupB');
  assert.equal(one.class,'groupB');
  assert.equal(one.total,2);
  assert.equal(one.states.submitted,2);
  assert.deepEqual(one.classes.map(entry => entry.class),['groupB']);
  const absent = store.summary('groupC');
  assert.equal(absent.total,0);
  assert.deepEqual(absent.classes.map(entry => entry.class),['groupC']);
  assert.throws(()=>store.summary('bad name!'),/班级编号/);
});

test('concurrent incompatible decisions yield one terminal state and keep original evidence',async()=>{
  const store = await openRecords(null,index);
  const item = await store.submit(request());
  const results = await Promise.allSettled([
    store.review(item.id,{revision:1,decision:'needs-work',note:'请检查断纱边缘'}),
    store.review(item.id,{revision:1,decision:'accepted',note:'通过'}),
  ]);
  assert.equal(results[0].status,'fulfilled');
  assert.equal(results[1].status,'rejected');
  assert.equal(results[1].reason.status,409);
  const accepted = store.get(item.id);
  assert.equal(accepted.revision,2);
  assert.equal(accepted.state,'needs-work');
  assert.equal(accepted.decision.note,'请检查断纱边缘');
  assert.deepEqual(accepted.marks,[mark]);
  assert.deepEqual(await store.submit(request()),accepted);
  assert.throws(()=>store.review(item.id,{revision:2,decision:'needs-work',note:'  '}),/复核内容/);
  await assert.rejects(store.review(item.id,{revision:2,decision:'accepted'}),/已复核/);
  await assert.rejects(store.review('missing',{revision:1,decision:'accepted'}),/找不到/);
  assert.equal(store.list('groupA','needs-work').items.length,1);
  assert.equal(store.list('groupA','submitted').items.length,0);
});

test('persistent state reopens, detects inconsistent evidence, and preserves other records',async()=>{
  const directory = await mkdtemp(path.join(os.tmpdir(),'loom-record-'));
  try {
    const first = await openRecords(directory,index);
    const [item,other] = await Promise.all([first.submit(request('one')),first.submit(request('two',[]))]);
    await first.review(item.id,{revision:1,decision:'accepted',note:'合格'});
    const second = await openRecords(directory,index);
    assert.equal(second.list('groupA').items.length,2);
    assert.equal(second.get(item.id).revision,2);
    assert.equal(second.get(item.id).decision.note,'合格');
    assert.deepEqual(await second.submit(request('two',[])),other);
    assert.deepEqual(await readdir(directory),['reviews.json']);
    const third = await second.submit(request('three'));
    assert.equal(third.seq,3);
    await assert.rejects(openRecords(directory,makeRoll({version:'dense'})),/版本/);
    const filename = path.join(directory,'reviews.json');
    const data = JSON.parse(await readFile(filename,'utf8'));
    data.records[0].accuracy.matched++;
    await writeFile(filename,JSON.stringify(data));
    await assert.rejects(openRecords(directory,index),/标记不一致/);
    data.records[0].accuracy.matched--;
    delete data.records[0].class;
    await writeFile(filename,JSON.stringify(data));
    await assert.rejects(openRecords(directory,index),/班级编号/);
  } finally {
    await rm(directory,{recursive:true,force:true});
  }
});
