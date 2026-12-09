import {makeRoll} from '../mill/pattern.js';

function range(value,min,max,key,integer=true) {
  if (!Number.isFinite(value) || value < min || value > max ||
      (integer && !Number.isInteger(value))) {
    throw new Error('工况超界 ' + key);
  }
  return value;
}

function group(raw) {
  if (!raw || !/^[a-zA-Z0-9_-]{1,60}$/.test(raw.class)) throw new Error('需要班级编号');
  return {
    class:raw.class,
    records:range(raw.records ?? 6,0,300,'records'),
    reviewed:range(raw.reviewed ?? 0,0,300,'reviewed'),
    returned:range(raw.returned ?? 0,0,300,'returned'),
  };
}

const studentActions = ['inspect','analyze','submit'];
const teacherActions = ['summary','page','detail','review'];

export function workload(raw) {
  if (!raw || !/^[a-z][a-z0-9-]{0,39}$/.test(raw.name)) throw new Error('需要工况编号');
  const actions = raw.actions ?? ['inspect'];
  if (!Array.isArray(actions) || actions.some(item => ![...studentActions,...teacherActions].includes(item)) ||
      new Set(actions).size !== actions.length) {
    throw new Error('无效操作轨迹');
  }
  const teacher = actions.some(item => teacherActions.includes(item));
  if (teacher) {
    if (actions.some(item => studentActions.includes(item)) ||
        actions[0] !== 'page' && actions[0] !== 'detail' ||
        actions.some(item => item === 'detail' || item === 'review') && !actions.includes('page') ||
        actions.includes('review') && (!actions.includes('detail') ||
          actions.indexOf('review') <= actions.indexOf('detail'))) {
      throw new Error('无效教师轨迹');
    }
  } else if (actions[0] !== 'inspect' ||
      actions.some(item => item !== 'inspect' && item !== 'analyze' && item !== 'submit') ||
      actions.indexOf('submit') > -1 && actions.slice(actions.indexOf('submit')).some(item => item !== 'submit')) {
    throw new Error('无效操作轨迹');
  }
  const roll = makeRoll({version:raw.version,count:raw.count});
  const groups = teacher ?
    (Array.isArray(raw.groups) && raw.groups.length ? raw.groups.map(group) :
      [group({class:'groupA',records:raw.records ?? 6})]) :
    null;
  if (teacher) {
    if (!groups.length || groups.length > 8) throw new Error('班级数量无效');
    if (new Set(groups.map(item => item.class)).size !== groups.length) throw new Error('重复班级编号');
    for (const item of groups) {
      if (item.reviewed + item.returned > item.records) throw new Error('复核数量超过记录');
    }
  }
  return {
    name:raw.name,actions:[...actions],teacher,
    version:roll.version,count:roll.tiles.length,
    tile:range(raw.tile ?? 2,1,roll.tiles.length,'tile'),
    latency:range(raw.latency ?? 20,0,1500,'latency'),
    throughput:range(raw.throughput ?? 20000,128,100000,'throughput'),
    cpu:range(raw.cpu ?? 1,1,8,'cpu',false),
    width:range(raw.width ?? 1000,320,1920,'width'),
    height:range(raw.height ?? 800,400,1440,'height'),
    tileDelay:range(raw.tileDelay ?? 0,0,2500,'tileDelay'),
    samples:range(raw.samples ?? 1,1,5,'samples'),
    groups,
  };
}

export function validatePlan(items) {
  if (!Array.isArray(items) || !items.length || items.length > 10) throw new Error('工况数量无效');
  const list = items.map(workload);
  if (new Set(list.map(item => item.name)).size !== list.length) throw new Error('重复工况编号');
  return list;
}

export const standardPlan = [
  {name:'manual-mobile',actions:['inspect','submit'],version:'twill',width:390,height:740,cpu:3,throughput:2200,latency:65},
  {name:'assisted-check',actions:['inspect','analyze','submit'],version:'plain',tile:2,count:16},
  {name:'clean-check',actions:['inspect','analyze'],version:'dense',tile:1,tileDelay:90},
  {name:'teacher-small',actions:['page','detail','review'],version:'plain',count:8,
    groups:[{class:'groupA',records:6,reviewed:1}]},
  {name:'teacher-multi',actions:['page','detail','review'],version:'twill',count:16,
    groups:[
      {class:'groupA',records:42,reviewed:2},
      {class:'groupB',records:42,reviewed:1},
      {class:'groupC',records:42,reviewed:2},
      {class:'groupD',records:42,reviewed:3},
      {class:'groupE',records:42,reviewed:1},
    ]},
];
