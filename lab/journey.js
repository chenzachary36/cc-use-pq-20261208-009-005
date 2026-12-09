import {chromium} from 'playwright-core';
import {access} from 'node:fs/promises';
import {startMill} from '../mill/server.js';
import {analyzePixels} from '../workbench/tools/histogram.js';
import {renderTile,sampleMark} from '../mill/pattern.js';
import {observe,browserEntries,parseTimeline} from './trace.js';

const executable = '/ms-playwright/chromium-1194/chrome-linux/chrome';

export async function launch() {
  await access(executable);
  return chromium.launch({executablePath:executable,headless:true,
    args:['--no-sandbox','--disable-dev-shm-usage','--disable-background-networking'],timeout:15000});
}

function check(actual,expected,info) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(info + '：' + JSON.stringify(actual) + ' != ' + JSON.stringify(expected));
  }
}

async function seed(source,workload) {
  if (!workload.groups) return;
  const mark = sampleMark(source.roll,workload.tile - 1);
  for (const group of workload.groups) {
    for (let index = 0; index < group.records; index++) {
      const decision = index < group.reviewed ? 'accepted' :
        index < group.reviewed + group.returned ? 'needs-work' : null;
      const student = group.class + '-s' + String(index + 1).padStart(3,'0');
      const receipt = await source.records.submit({
        student,class:group.class,roll:source.roll.id,request:'seed-' + (index + 1),
        marks:[mark],
      });
      if (decision) {
        await source.records.review(receipt.id,{revision:1,decision,
          note:decision === 'needs-work' ? '请重标' : '合格'});
      }
    }
  }
}

async function newStudio(context,source,workload,station,errors) {
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.on('pageerror',error => errors.push(error.message));
  page.on('requestfailed',request => errors.push(request.url() + ' ' + request.failure()?.errorText));
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled',{cacheDisabled:true});
  await cdp.send('Network.emulateNetworkConditions',{
    offline:false,latency:workload.latency,
    downloadThroughput:workload.throughput * 125,uploadThroughput:workload.throughput * 125,
  });
  await cdp.send('Emulation.setCPUThrottlingRate',{rate:workload.cpu});
  await page.addInitScript(observe);
  const response = await page.goto(source.url + station,{waitUntil:'domcontentloaded'});
  check(await response.headerValue('x-loom-build'),source.manifest.id,'构建身份');
  await page.waitForFunction(() => document.body.dataset.ready === 'true');
  if (station !== '/review') {
    check(await page.locator('#tiles button').count(),source.roll.tiles.length,'图块目录');
  }
  return page;
}

async function runStep(page,segments,step,run) {
  const begin = await page.evaluate(() => performance.now());
  const result = await run();
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  const end = await page.evaluate(() => performance.now());
  segments.push({step,begin,end});
  return result;
}

async function canvasCenter(page) {
  return page.locator('#swatch').evaluate(canvas => {
    const pixel = canvas.getContext('2d').getImageData(
      Math.floor(canvas.width / 2),Math.floor(canvas.height / 2),1,1).data;
    return [canvas.width,canvas.height,pixel[0],pixel[1],pixel[2],pixel[3]];
  });
}

async function inspect(page,tile,roll) {
  await page.locator('[data-tile="' + tile.id + '"]').first().click();
  await page.waitForFunction(id => {
    const canvas = document.querySelector('#swatch');
    return canvas.dataset.tile === id && canvas.dataset.ready === 'true';
  },tile.id);
  const value = renderTile(roll,tile.id)[Math.floor(tile.height / 2) * tile.width + Math.floor(tile.width / 2)];
  check(await canvasCenter(page),[tile.width,tile.height,value,value,value,255],'实际可见图块像素');
  const swatch = page.locator('#swatch');
  await swatch.scrollIntoViewIfNeeded();
  await swatch.click({position:{x:36,y:32}});
  check(await page.locator('#mark-count').getAttribute('data-amount'),'1','实际标记数量');
  return {tile:tile.id,center:value};
}

async function analyze(page,tile,roll) {
  await page.locator('#analysis-open').click();
  await page.waitForFunction(() => document.querySelector('#analysis-result')?.dataset.ready === 'true');
  const expected = analyzePixels(renderTile(roll,tile.id),tile.width,tile.height,45).flagged;
  check(Number(await page.locator('#analysis-result').getAttribute('data-flagged')),expected,'后台分析');
  check(await page.locator('.histogram span').count(),16,'直方图区间');
  return expected;
}

async function submit(page,source,tile,group='groupA') {
  await page.locator('#submit').click();
  await page.waitForFunction(() => Boolean(document.querySelector('#status').dataset.receipt));
  const id = await page.locator('#status').getAttribute('data-receipt');
  const record = source.records.get(id);
  check(record.state,'submitted','已保存学生提交');
  check(record.marks.length,1,'保存标记');
  check(record.marks[0].tile,tile.id,'保存图块身份');
  check(record.class,group,'保存班级范围');
  return {id,mark:record.marks[0],class:group};
}

async function request(page,action,match) {
  const response = page.waitForResponse(response =>
    new URL(response.url()).pathname === match,{timeout:15000});
  await action();
  return response;
}

async function chooseClass(page,className) {
  if (await page.locator('#review-class').inputValue() !== className) {
    await request(page,() => page.locator('#review-class').selectOption(className),'/api/reviews');
  }
  await page.waitForFunction(name => document.querySelector('#review-counts')?.dataset.class === name,
    className);
  const total = Number(await page.locator('#review-counts').getAttribute('data-total'));
  const all = Number(await page.locator('#review-state-all').getAttribute('data-count'));
  check(all,total,'班级总数');
  check(Number(await page.locator('#review-counts').getAttribute('data-submitted')) +
    Number(await page.locator('#review-counts').getAttribute('data-accepted')) +
    Number(await page.locator('#review-counts').getAttribute('data-needsWork')),total,'状态合计');
  return total;
}

async function loadAll(page) {
  const seen = new Map();
  const classes = new Set();
  let guard = 0;
  while (guard++ < 60) {
    const rows = page.locator('#review-list [data-review]');
    const amount = await rows.count();
    for (let index = 0; index < amount; index++) {
      const row = rows.nth(index);
      const id = await row.getAttribute('data-review');
      seen.set(id,await row.getAttribute('data-record-state'));
      classes.add(await row.evaluate(node => node.closest('.record').dataset.class));
    }
    if (await page.locator('#review-more').isHidden()) break;
    const before = seen.size;
    await request(page,() => page.locator('#review-more').click(),'/api/reviews');
    await page.waitForFunction(total => document.querySelectorAll('#review-list [data-review]').length >= total,before + 1);
    check(Number(await page.locator('#review-list').getAttribute('data-total')),
      await page.locator('#review-list [data-review]').count(),'列表计数与实际行一致');
  }
  return {ids:[...seen.keys()],states:[...seen.values()],students:[...classes]};
}

async function runTeacher(page,source,workload,segments) {
  const groups = workload.groups;
  const target = groups[0];
  const names = await page.locator('#review-class option').evaluateAll(options =>
    options.map(option => option.value));
  check(names.length,groups.length,'班级目录');
  const browsed = await runStep(page,segments,'page',async () => {
    const total = await chooseClass(page,target.class);
    await request(page,() => page.locator('#review-state-all').click(),'/api/reviews');
    await page.waitForFunction(() => document.querySelector('#review-list')?.dataset.class !== undefined);
    const all = await loadAll(page);
    return {total,all};
  });
  check(browsed.total,target.records,'班级记录总数');
  check(browsed.all.ids.length,target.records,'翻页读取记录数');
  check(browsed.all.students.every(name => name === target.class),true,'记录只来自当前班级');
  const submitted = browsed.all.ids.find((id,index) => browsed.all.states[index] === 'submitted');
  check(Boolean(submitted),true,'存在待复核记录');
  const detail = await runStep(page,segments,'detail',async () => {
    await page.locator('[data-review="' + submitted + '"]').click();
    await page.waitForFunction(id => document.querySelector('#review-detail')?.dataset.record === id,submitted);
    const item = source.records.get(submitted);
    const shape = source.roll.tiles.find(tile => tile.id === item.marks[0].tile);
    await page.waitForFunction(() => document.querySelectorAll('#review-marks [data-preview]').length > 0);
    await page.locator('[data-preview="' + shape.id + '"]').click();
    await page.waitForFunction(id => {
      const canvas = document.querySelector('#review-canvas');
      return canvas?.hidden === false && canvas.dataset.tile === id;
    },shape.id);
    const pixels = renderTile(source.roll,shape.id);
    const centre = await page.locator('#review-canvas').evaluate(canvas => {
      const context = canvas.getContext('2d');
      return {width:canvas.width,height:canvas.height,
        pixel:context.getImageData(Math.floor(canvas.width / 2),Math.floor(canvas.height / 2),1,1).data[0]};
    });
    check(centre.width,shape.width,'详情画布宽度');
    check(centre.height,shape.height,'详情画布高度');
    check(centre.pixel,pixels[Math.floor(shape.height / 2) * shape.width + Math.floor(shape.width / 2)],
      '详情实际像素');
    return {id:submitted,state:item.state,tile:shape.id};
  });
  check(detail.state,'submitted','详情状态');
  const reviewed = await runStep(page,segments,'teacher',async () => {
    await page.locator('#teacher-note').fill('课堂确认');
    await page.locator('#decision-accepted').click();
    await page.waitForFunction(id => {
      return document.querySelector('#review-detail').dataset.state === 'accepted' &&
        document.querySelector('#review-list [data-review="' + id + '"]')?.dataset.recordState === 'accepted';
    },submitted);
    await page.waitForFunction(id => document.querySelector('#review-detail').dataset.record === id,submitted);
    const record = source.records.get(submitted);
    check(record.state,'accepted','复核后状态');
    const submittedCount = Number(await page.locator('#review-counts').getAttribute('data-submitted'));
    const acceptedCount = Number(await page.locator('#review-counts').getAttribute('data-accepted'));
    const again = await loadAll(page);
    return {state:record.state,submitted:submittedCount,accepted:acceptedCount,rows:again.ids.length};
  });
  check(reviewed.submitted,target.records - target.reviewed - target.returned - 1,'汇总待复核减少');
  check(reviewed.accepted,target.reviewed + 1,'汇总通过增加');
  check(reviewed.rows,target.records,'复核后翻页仍完整');
  return {class:target.class,total:browsed.total,rows:browsed.all.ids.length,
    detail,reviewed};
}

export async function runJourney(browser,folder,workload,sequence) {
  const source = await startMill(folder,workload);
  let context;
  try {
    await seed(source,workload);
    context = await browser.newContext({
      viewport:{width:workload.width,height:workload.height},serviceWorkers:'block',
    });
    await context.route('**/*',route => new URL(route.request().url()).origin === source.url ?
      route.continue() : route.abort());
    const errors = [];
    const station = workload.teacher ? 'review' : 'student';
    const page = await newStudio(context,source,workload,
      workload.teacher ? '/review' : '/',errors);
    const ready = await page.evaluate(() => performance.getEntriesByName('studio-ready')[0].startTime);
    const segments = [{step:'home',begin:0,end:ready}];
    const tile = source.roll.tiles[workload.tile - 1];
    const observed = {roll:source.roll.id};
    if (workload.teacher) {
      observed.teacher = await runTeacher(page,source,workload,segments);
    } else {
      for (const action of workload.actions) {
        if (action === 'inspect') {
          observed.inspect = await runStep(page,segments,'inspect',() => inspect(page,tile,source.roll));
        } else if (action === 'analyze') {
          observed.flagged = await runStep(page,segments,'analysis',() => analyze(page,tile,source.roll));
        } else if (action === 'submit') {
          observed.mark = (await runStep(page,segments,'submit',() => submit(page,source,tile))).mark;
        }
      }
    }
    const raw = await page.evaluate(browserEntries);
    const timeline = parseTimeline(raw,source.url,source.manifest,segments);
    if (errors.length) throw new Error('浏览器异常 ' + errors.join(' / '));
    const http = source.requests.map(({path,method,status,bytes,elapsed}) => ({path,method,status,bytes,elapsed}));
    return {
      build:source.manifest.id,mode:source.manifest.mode,workload:workload.name,sequence,
      browser:browser.version(),station,observed,timeline,http,
      workerBytes:http.filter(item => item.path === '/' + source.manifest.worker)
        .reduce((sum,item) => sum + item.bytes,0),
    };
  } finally {
    try {
      if (context) await context.close();
    } finally {
      await source.close();
    }
  }
}
