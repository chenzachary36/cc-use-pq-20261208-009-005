import {api,post,element,control,paint,tileBytes} from '../view.js';

const statusNames = {submitted:'待复核',accepted:'通过','needs-work':'需改进'};

function emptyStates() {
  return {submitted:0,accepted:0,'needs-work':0};
}

export function mountReview(container,access) {
  const classSelect = element('select','',{id:'review-class','aria-label':'班级范围'});
  const chips = element('section','',{id:'review-summary','aria-label':'班级汇总'});
  const summaryLine = element('p','',{id:'review-counts'});
  const refresh = control('刷新汇总','review-refresh');
  const status = element('p','',{id:'review-status',role:'status'});
  const list = element('section','',{id:'review-list'});
  const more = control('加载更多','review-more');
  const detail = element('section','',{id:'review-detail'});
  const view = {class:'',state:'',cursor:null,generation:0,previews:0,shown:false,
    roll:null,classes:[],pinned:Boolean(access['x-loom-class'])};
  container.replaceChildren(element('h2','教师复核'),classSelect,chips,summaryLine,refresh,
    status,list,more,detail);
  more.hidden = true;
  classSelect.disabled = true;

  function query(extra={}) {
    const params = new URLSearchParams(extra);
    if (view.class) params.set('class',view.class);
    return params;
  }

  function renderCounts(entry) {
    chips.replaceChildren();
    const total = control('全部 ' + entry.total,'review-state-all');
    total.dataset.state = '';
    total.dataset.count = String(entry.total);
    chips.append(total);
    for (const [state,label] of Object.entries(statusNames)) {
      const button = control(label + ' ' + entry.states[state],'review-state-' + state);
      button.dataset.state = state;
      button.dataset.count = String(entry.states[state]);
      chips.append(button);
    }
    for (const button of chips.querySelectorAll('button')) {
      button.setAttribute('aria-pressed',String(button.dataset.state === view.state));
    }
    summaryLine.textContent = '班级 ' + view.class + '：共 ' + entry.total + ' 份，待复核 ' +
      entry.states.submitted + '，通过 ' + entry.states.accepted +
      '，需改进 ' + entry.states['needs-work'];
    summaryLine.dataset.class = view.class;
    summaryLine.dataset.total = String(entry.total);
    summaryLine.dataset.submitted = String(entry.states.submitted);
    summaryLine.dataset.accepted = String(entry.states.accepted);
    summaryLine.dataset.needsWork = String(entry.states['needs-work']);
  }

  function empty() {
    return {class:view.class,total:0,states:emptyStates()};
  }

  async function loadSummary() {
    const result = await api('/api/summary' + (view.class ? '?class=' + encodeURIComponent(view.class) : ''));
    if (result.class === null) {
      view.classes = result.classes;
      if (!view.class) view.class = access['x-loom-class'] || result.classes[0]?.class || '';
    } else if (!view.classes.some(entry => entry.class === result.class)) {
      view.classes = [...view.classes,{class:result.class,total:result.total,states:result.states}];
    }
    if (view.class && !view.classes.some(entry => entry.class === view.class)) {
      view.classes = [...view.classes,empty()];
    }
    classSelect.replaceChildren();
    for (const entry of view.classes) {
      classSelect.append(element('option',entry.class + '（' + entry.total + ' 份）',{value:entry.class}));
    }
    classSelect.value = view.class;
    classSelect.disabled = view.pinned || !view.classes.length;
    const selected = result.class === null ?
      view.classes.find(entry => entry.class === view.class) ?? empty() : result;
    renderCounts(selected);
    if (!view.shown) status.textContent = '选择状态后读取记录';
  }

  async function loadPage(reset) {
    if (!view.class) {
      status.textContent = '需要先选择班级';
      return;
    }
    const current = ++view.generation;
    if (reset) {
      view.cursor = null;
      list.replaceChildren();
      delete list.dataset.total;
      delete list.dataset.class;
      delete list.dataset.state;
    }
    status.textContent = '正在读取记录';
    try {
      const params = query({state:view.state,limit:'20'});
      if (view.cursor) params.set('cursor',view.cursor);
      const page = await api('/api/reviews?' + params.toString());
      if (current !== view.generation) return;
      if (page.class !== view.class) throw new Error('班级范围不一致');
      const added = [];
      for (const item of page.items) {
        if (list.querySelector('[data-review="' + item.id + '"]')) continue;
        if (item.class !== view.class) throw new Error('记录超出班级范围');
        const trigger = control('查看 ' + item.student);
        trigger.dataset.review = item.id;
        trigger.dataset.recordState = item.state;
        const row = element('div','',{class:'record','data-state':item.state,'data-class':item.class});
        row.append(trigger,element('span',statusNames[item.state] + ' · ' + item.marked + ' 个标记'));
        list.append(row);
        added.push(item);
      }
      view.cursor = page.next;
      view.shown = true;
      more.hidden = !page.next;
      const loaded = list.querySelectorAll('[data-review]').length;
      list.dataset.total = String(loaded);
      list.dataset.state = view.state;
      list.dataset.class = view.class;
      status.textContent = loaded + ' 条已载入' + (page.next ? '，还有更多' : '');
      return added;
    } catch (error) {
      if (current === view.generation) status.textContent = error.message;
      throw error;
    }
  }

  async function show(id) {
    const current = ++view.generation;
    try {
      const item = await api('/api/reviews/' + encodeURIComponent(id) + '?' + query().toString());
      if (current !== view.generation) return;
      if (item.class !== view.class) throw new Error('记录超出班级范围');
      detail.replaceChildren();
      detail.dataset.record = item.id;
      detail.dataset.state = item.state;
      const figures = element('ul','',{id:'review-marks'});
      const canvas = element('canvas','',{id:'review-canvas',hidden:true});
      for (const mark of item.marks) {
        const toggle = control(mark.tile + ' · ' + mark.kind + ' · ' + mark.x + ',' + mark.y);
        toggle.dataset.preview = mark.tile;
        toggle.addEventListener('click',async () => {
          const preview = ++view.previews;
          try {
            const index = view.roll ?? await api('/api/roll');
            view.roll = index;
            const shape = index.tiles.find(tile => tile.id === mark.tile);
            const pixels = await tileBytes(item.roll,shape);
            if (current !== view.generation || preview !== view.previews) return;
            paint(canvas,shape,pixels,item.marks.filter(value => value.tile === mark.tile));
            canvas.hidden = false;
            canvas.dataset.tile = shape.id;
          } catch (error) {
            if (current === view.generation && preview === view.previews) status.textContent = error.message;
          }
        });
        const row = element('li');
        row.append(toggle);
        figures.append(row);
      }
      const assessment = element('p',
        '匹配 ' + item.accuracy.matched + ' · 多标 ' + item.accuracy.extra + ' · 漏标 ' + item.accuracy.missed,
        {id:'review-assessment'});
      detail.append(element('h3',item.student),assessment,figures,canvas);
      if (item.state === 'submitted') {
        const note = element('textarea','',{id:'teacher-note',maxlength:240,placeholder:'复核意见'});
        detail.append(note);
        for (const [value,label] of [['accepted','确认通过'],['needs-work','退回改进']]) {
          const decision = control(label,'decision-' + value);
          decision.addEventListener('click',async () => {
            decision.disabled = true;
            try {
              const target = '/api/reviews/' + encodeURIComponent(id) + '?' + query().toString();
              await post(target,{revision:item.revision,decision:value,note:note.value});
              if (current !== view.generation) return;
              detail.dataset.state = value;
              await loadSummary();
              await loadPage(true);
            } catch (error) {
              if (current === view.generation) {
                status.textContent = error.message;
                decision.disabled = false;
              }
            }
          });
          detail.append(decision);
        }
      } else {
        detail.append(element('p',statusNames[item.state] + ' ' + (item.decision?.note ?? '')));
      }
      return item;
    } catch (error) {
      if (current === view.generation) status.textContent = error.message;
      throw error;
    }
  }

  list.addEventListener('click',event => {
    const id = event.target.closest('[data-review]')?.dataset.review;
    if (id) void show(id);
  });
  chips.addEventListener('click',event => {
    const state = event.target.closest('button[data-state]')?.dataset.state;
    if (state === undefined) return;
    view.state = state;
    for (const button of chips.querySelectorAll('button')) {
      button.setAttribute('aria-pressed',String(button.dataset.state === state));
    }
    detail.replaceChildren();
    void loadPage(true);
  });
  more.addEventListener('click',() => void loadPage(false));
  classSelect.addEventListener('change',() => {
    if (classSelect.value === view.class) return;
    view.class = classSelect.value;
    view.cursor = null;
    view.shown = false;
    view.state = '';
    detail.replaceChildren();
    list.replaceChildren();
    delete list.dataset.total;
    delete list.dataset.class;
    delete list.dataset.state;
    const change = ++view.generation;
    void loadSummary().then(() => {
      if (change === view.generation) return loadPage(true);
    }).catch(error => { status.textContent = error.message; });
  });
  refresh.addEventListener('click',async () => {
    await loadSummary();
    if (view.shown) await loadPage(true);
  });

  (async () => {
    try {
      await loadSummary();
      document.body.dataset.ready = 'true';
      performance.mark('studio-ready');
    } catch (error) {
      status.textContent = error.message;
      document.body.dataset.ready = 'error';
    }
  })();
}
