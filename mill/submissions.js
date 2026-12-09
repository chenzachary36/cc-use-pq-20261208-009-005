import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile,rename,unlink} from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {canonicalMarks,summarizeEvidence} from './pattern.js';

export class RecordProblem extends Error {
  constructor(status,message) {
    super(message);
    this.status = status;
  }
}

function identity(value,field) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,60}$/.test(value)) {
    throw new RecordProblem(400,field + ' 无效');
  }
  return value;
}

const states = ['submitted','accepted','needs-work'];

function zeroStates() {
  return {submitted:0,accepted:0,'needs-work':0};
}

function encodeCursor(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function decodeCursor(raw,className,state,order) {
  let value;
  try {
    value = JSON.parse(Buffer.from(raw,'base64url').toString('utf8'));
  } catch {
    throw new RecordProblem(400,'翻页位置无效');
  }
  if (!value || !Number.isInteger(value.after) || value.after < 0 ||
      value.class !== className || value.state !== state || value.order !== order) {
    throw new RecordProblem(400,'翻页位置与当前范围不一致');
  }
  return value.after;
}

function pageLimit(value) {
  const size = value === undefined || value === null || value === '' ? 20 : Number(value);
  if (!Number.isInteger(size) || size < 1 || size > 50) throw new RecordProblem(400,'翻页数量无效');
  return size;
}

function fingerprint(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function commitFile(filename,data) {
  const temporary = filename + '.' + randomUUID();
  return (async () => {
    try {
      await writeFile(temporary,JSON.stringify(data) + '\n',{flag:'wx'});
      await rename(temporary,filename);
    } finally {
      await unlink(temporary).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
    }
  })();
}

function verifyStored(item,roll) {
  if (!item || typeof item.id !== 'string' || typeof item.student !== 'string' ||
      !item.id.startsWith(item.student + '.') || item.roll !== roll.id ||
      !Number.isInteger(item.seq) || item.seq < 1 ||
      !['submitted','accepted','needs-work'].includes(item.state)) {
    throw new Error('提交文件包含无效条目');
  }
  identity(item.student,'学生编号');
  identity(item.class,'班级编号');
  identity(item.id.slice(item.student.length + 1),'请求编号');
  const marks = canonicalMarks(roll,item.marks);
  const accuracy = summarizeEvidence(roll,marks);
  if (fingerprint(marks) !== item.content ||
      Object.keys(accuracy).some(key => accuracy[key] !== item.accuracy?.[key])) {
    throw new Error('留存提交与标记不一致');
  }
  if (item.state === 'submitted') {
    if (item.revision !== 1 || item.decision !== null) throw new Error('待复核记录无效');
  } else if (item.revision !== 2 || typeof item.decision?.note !== 'string' ||
      item.decision.note.length > 240 || (item.state === 'needs-work' && !item.decision.note.trim())) {
    throw new Error('复核记录无效');
  }
}

export async function openRecords(directory,roll) {
  const records = new Map();
  let sequence = 0;
  let chain = Promise.resolve();
  const filename = directory ? path.join(directory,'reviews.json') : null;
  const touch = item => {
    if (item.seq > sequence) sequence = item.seq;
    return item;
  };
  if (filename) {
    await mkdir(directory,{recursive:true});
    try {
      const stored = JSON.parse(await readFile(filename,'utf8'));
      if (stored.schema !== 1 || stored.roll !== roll.id || !Array.isArray(stored.records)) {
        throw new Error('提交文件与练习版本不匹配');
      }
      for (const item of stored.records) {
        verifyStored(item,roll);
        if (records.has(item.id)) throw new Error('提交文件包含重复条目');
        records.set(item.id,touch(item));
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  function transact(operation) {
    const result = chain.then(async () => {
      const next = new Map(records);
      const item = operation(next);
      if (filename) {
        await commitFile(filename,{schema:1,roll:roll.id,records:[...next.values()]});
      }
      records.clear();
      for (const [id,record] of next) records.set(id,record);
      return structuredClone(item);
    });
    chain = result.then(() => {},() => {});
    return result;
  }
  function page(className,state,cursor,size,order) {
    const bound = className ? identity(className,'班级编号') : null;
    if (state && !states.includes(state)) throw new RecordProblem(400,'未知复核状态');
    if (!['new','old'].includes(order)) throw new RecordProblem(400,'翻页方向无效');
    const amount = pageLimit(size);
    const start = order === 'new' ? Number.MAX_SAFE_INTEGER : 0;
    const after = cursor ? decodeCursor(cursor,bound ?? '',state ?? '',order) : start;
    const matched = [...records.values()]
      .filter(item => (!bound || item.class === bound) &&
        (!state || item.state === state) &&
        (order === 'new' ? item.seq < after : item.seq > after))
      .sort((a,b) => order === 'new' ? b.seq - a.seq : a.seq - b.seq);
    const window = matched.slice(0,amount + 1);
    const rows = window.slice(0,amount);
    return {
      class:bound,state:state ?? '',order,size:amount,
      items:rows.map(({id,student,class:group,state:status,revision,roll,accuracy,seq}) =>
        ({id,student,class:group,state:status,revision,roll,marked:accuracy.marked,seq}),
      ),
      next:window.length > amount && rows.length ?
        encodeCursor({class:bound ?? '',state:state ?? '',order,after:rows.at(-1).seq}) : null,
      hasMore:window.length > amount,
    };
  }
  return {
    submit(input) {
      const student = identity(input.student,'学生编号');
      const className = input.class === undefined ? 'default' : identity(input.class,'班级编号');
      const request = identity(input.request,'请求编号');
      if (input.roll !== roll.id) throw new RecordProblem(409,'练习版本已改变');
      const marks = canonicalMarks(roll,input.marks);
      const id = student + '.' + request;
      const content = fingerprint(marks);
      return transact(next => {
        const existing = next.get(id);
        if (existing) {
          if (existing.content !== content) throw new RecordProblem(409,'请求编号已用于不同标记');
          if (existing.class !== className) throw new RecordProblem(409,'请求编号已用于其他班级');
          return existing;
        }
        const item = {
          id,student,class:className,roll:roll.id,revision:1,state:'submitted',marks,content,
          accuracy:summarizeEvidence(roll,marks),decision:null,seq:++sequence,
        };
        next.set(id,item);
        return item;
      });
    },
    review(id,input) {
      const {revision,decision} = input;
      const note = String(input.note ?? '').trim();
      if (!Number.isInteger(revision) || !['accepted','needs-work'].includes(decision) ||
          note.length > 240 || (decision === 'needs-work' && !note)) {
        throw new RecordProblem(400,'复核内容无效');
      }
      return transact(next => {
        const previous = next.get(id);
        if (!previous) throw new RecordProblem(404,'找不到提交');
        if (previous.revision !== revision || previous.state !== 'submitted') {
          throw new RecordProblem(409,'已复核，请更新列表');
        }
        const item = {...previous, revision:revision + 1,state:decision,decision:{note}};
        next.set(id,item);
        return item;
      });
    },
    summary(className) {
      const all = [...records.values()];
      const overall = zeroStates();
      const classes = new Map();
      for (const item of all) {
        const entry = classes.get(item.class) ?? {class:item.class,total:0,states:zeroStates()};
        entry.states[item.state]++;
        entry.total++;
        classes.set(item.class,entry);
        overall[item.state]++;
      }
      if (className === undefined || className === null || className === '') {
        const list = [...classes.values()].sort((a,b) => a.class.localeCompare(b.class));
        return {class:null,total:all.length,states:overall,classes:list};
      }
      const bound = identity(className,'班级编号');
      const entry = classes.get(bound);
      const selected = entry ? structuredClone(entry) : {class:bound,total:0,states:zeroStates()};
      return {...selected,classes:[structuredClone(selected)]};
    },
    list(className,state,cursor,size,order='new') {
      return structuredClone(page(className,state,cursor,size,order));
    },
    get(id) {
      const entry = records.get(id);
      if (!entry) throw new RecordProblem(404,'找不到提交');
      return structuredClone(entry);
    },
  };
}

export function receipt(record) {
  return {
    id:record.id, roll:record.roll, revision:record.revision,
    state:record.state, marked:record.marks.length,
  };
}
