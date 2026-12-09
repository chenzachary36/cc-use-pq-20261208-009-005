import {RecordProblem} from './submissions.js';

const identifier = /^[a-zA-Z0-9_-]{1,60}$/;

function header(request,name) {
  const value = request.headers[name];
  if (value === undefined) return null;
  if (Array.isArray(value)) throw new RecordProblem(400,'访问范围重复');
  return value;
}

function identifierValue(value,label,required) {
  if (value === null || value === '') {
    if (required) throw new RecordProblem(401,'缺少' + label);
    return null;
  }
  if (!identifier.test(value)) throw new RecordProblem(400,label + ' 无效');
  return value;
}

export function scope(request,role) {
  const actual = header(request,'x-loom-role');
  if (actual === null) throw new RecordProblem(401,'缺少访问范围');
  if (actual !== role) throw new RecordProblem(403,'当前角色无权访问');
  const className = identifierValue(header(request,'x-loom-class'),'班级范围',role === 'student');
  const student = identifierValue(header(request,'x-loom-student'),'学生范围',role === 'student');
  if (role !== 'student' && student !== null) throw new RecordProblem(400,'教师范围不应包含学生');
  return {role,class:className,student};
}

export function teacherClass(current,requested,{allowAll=false}={}) {
  const value = identifierValue(requested, '班级范围', false);
  const resolved = value ?? current.class;
  if (current.class && resolved && resolved !== current.class) {
    throw new RecordProblem(403,'超出班级范围');
  }
  if (!resolved && !allowAll) throw new RecordProblem(400,'需要班级范围');
  return resolved;
}

export function studentRecord(current,record) {
  if (record.class !== current.class || record.student !== current.student) {
    throw new RecordProblem(403,'只能确认自己的记录');
  }
  return record;
}

export function studentSubmission(current,body) {
  if (body.class !== current.class || body.student !== current.student) {
    throw new RecordProblem(403,'只能提交自己的记录');
  }
}
