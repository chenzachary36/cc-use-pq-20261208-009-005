import {element,control,optionList,api,post,position,tileBytes,paint,useAccess} from './view.js';

const root = document.querySelector('main');
const output = document.querySelector('#status');

if (document.body.dataset.station === 'review') {
  const teacherScope = {'x-loom-role':'teacher'};
  const chosen = new URL(location.href).searchParams.get('class');
  if (chosen) teacherScope['x-loom-class'] = chosen;
  useAccess(() => teacherScope);
  import('./tools/reviewer.js').then(tool => tool.mountReview(root,teacherScope)).catch(error => {
    output.textContent = error.message;
    document.body.dataset.ready = 'error';
  });
} else {
  startStudent();
}

function startStudent() {
  const params = new URL(location.href).searchParams;
  const state = {roll:null,current:null,pixels:null,marks:[],selection:0,analysis:0,submission:null,receipt:null};
  const canvas = element('canvas','',{id:'swatch','aria-label':'练习布面'});
  const tiles = element('nav','',{id:'tiles','aria-label':'练习图块'});
  const classify = optionList('classify',[['break','断纱'],['stain','污点'],['knot','结节']]);
  const controls = element('section','',{class:'controls'});
  const analysis = control('亮度分析','analysis-open');
  const remove = control('撤销最后标记','undo');
  const submit = control('提交复核','submit');
  const confirm = control('确认我的记录','view-own');
  const feedback = element('section','',{id:'workspace-tools'});
  const group = element('input','',{id:'student-class',value:params.get('class') ?? 'groupA',
    maxlength:60,'aria-label':'班级'});
  const student = element('input','',{id:'student',value:params.get('student') ?? 'student-demo',
    maxlength:60,'aria-label':'学生编号'});
  const summary = element('output','标记 0 处',{id:'mark-count'});
  const picture = element('section','',{class:'picture'});
  picture.append(canvas);
  controls.append(classify,analysis,remove,group,student,submit,confirm,summary);
  root.append(tiles,controls,picture,feedback);
  confirm.disabled = true;

  useAccess(() => ({
    'x-loom-role':'student',
    'x-loom-class':group.value,
    'x-loom-student':student.value,
  }));

  function redraw() {
    if (state.current && state.pixels) {
      paint(canvas,state.current,state.pixels,state.marks.filter(mark => mark.tile === state.current.id));
    }
    summary.textContent = '标记 ' + state.marks.length + ' 处';
    summary.dataset.amount = state.marks.length;
    remove.disabled = !state.marks.length || Boolean(state.submission?.sending);
    submit.disabled = Boolean(state.submission?.sending);
  }

  async function selectTile(tile) {
    const selected = ++state.selection;
    ++state.analysis;
    state.current = tile;
    state.pixels = null;
    canvas.dataset.ready = 'false';
    feedback.replaceChildren();
    analysis.disabled = true;
    for (const button of tiles.querySelectorAll('button')) {
      button.setAttribute('aria-pressed',String(button.dataset.tile === tile.id));
    }
    output.textContent = '正在载入 ' + tile.id;
    performance.mark('tile-begin');
    try {
      const pixels = await tileBytes(state.roll.id,tile);
      if (selected !== state.selection) return;
      state.pixels = pixels;
      redraw();
      canvas.dataset.ready = 'true';
      canvas.dataset.tile = tile.id;
      analysis.disabled = false;
      output.textContent = '图块 ' + tile.id + ' 可标注';
      performance.mark('tile-end');
    } catch (error) {
      if (selected !== state.selection) return;
      canvas.dataset.ready = 'error';
      output.textContent = error.message;
    }
  }

  canvas.addEventListener('click',event => {
    if (!state.pixels || state.submission?.sending) return;
    const mark = {tile:state.current.id,kind:classify.value,
      ...position(canvas,event.clientX,event.clientY)};
    if (state.marks.length >= 120) {
      output.textContent = '每份练习最多 120 个标记';
      return;
    }
    if (!state.marks.some(item => item.tile === mark.tile && item.x === mark.x &&
        item.y === mark.y && item.kind === mark.kind)) {
      state.marks.push(mark);
      state.submission = null;
      state.receipt = null;
      confirm.disabled = true;
      redraw();
    }
  });

  remove.addEventListener('click',() => {
    if (state.submission?.sending) return;
    state.marks.pop();
    state.submission = null;
    state.receipt = null;
    confirm.disabled = true;
    redraw();
  });

  analysis.addEventListener('click',async () => {
    if (!state.pixels) return;
    const count = ++state.analysis;
    performance.mark('analysis-begin');
    try {
      const tool = await import('./tools/analysis.js');
      if (count !== state.analysis) return;
      tool.mountAnalysis(feedback,document.body.dataset.worker,state.current,state.pixels);
    } catch (error) {
      if (count === state.analysis) output.textContent = error.message;
    }
  });

  group.addEventListener('change',() => {
    if (!state.submission?.sending) {
      state.submission = null;
      state.receipt = null;
      confirm.disabled = true;
    }
  });
  student.addEventListener('change',() => {
    if (!state.submission?.sending) {
      state.submission = null;
      state.receipt = null;
      confirm.disabled = true;
    }
  });

  confirm.addEventListener('click',async () => {
    if (!state.receipt) return;
    try {
      const record = await api('/api/reviews/' + encodeURIComponent(state.receipt));
      output.textContent = '我的记录 ' + record.id + '：' + record.state + '，' + record.marked + ' 个标记';
      output.dataset.confirmed = record.id;
    } catch (error) {
      output.textContent = error.message;
    }
  });

  submit.addEventListener('click',async () => {
    if (!state.roll || state.submission?.sending) return;
    if (!state.submission) {
      state.submission = {request:crypto.randomUUID(),student:student.value,class:group.value,
        roll:state.roll.id,marks:[...state.marks]};
    }
    const current = state.submission;
    current.sending = true;
    student.disabled = true;
    group.disabled = true;
    redraw();
    delete output.dataset.receipt;
    performance.mark('submit-begin');
    try {
      const receipt = await post('/api/submissions',{
        request:current.request,student:current.student,class:current.class,
        roll:current.roll,marks:current.marks,
      });
      state.receipt = receipt.id;
      confirm.disabled = false;
      output.dataset.receipt = receipt.id;
      output.textContent = '已提交 ' + receipt.marked + ' 个标记';
      performance.mark('submit-end');
    } catch (error) {
      output.textContent = error.message;
    } finally {
      current.sending = false;
      student.disabled = false;
      group.disabled = false;
      redraw();
    }
  });

  async function boot() {
    try {
      state.roll = await api('/api/roll');
      document.querySelector('#roll-title').textContent = state.roll.title;
      for (const tile of state.roll.tiles) {
        const choice = control(tile.id);
        choice.dataset.tile = tile.id;
        choice.addEventListener('click',() => selectTile(tile));
        tiles.append(choice);
      }
      redraw();
      await selectTile(state.roll.tiles[0]);
      if (canvas.dataset.ready !== 'true') throw new Error('首张图块无法显示');
      document.body.dataset.ready = 'true';
      performance.mark('studio-ready');
    } catch (error) {
      output.textContent = error.message;
      document.body.dataset.ready = 'error';
    }
  }
  void boot();
}
