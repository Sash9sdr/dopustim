const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const { mkdir, readFile, readdir, rmdir } = require('node:fs/promises');
const { join } = require('node:path');
const { withDemo } = require('./check-guest-flow.cjs');
const responsive = process.env.RESPONSIVE_STAGE;
if(responsive && !/^[a-z0-9-]+$/.test(responsive)) throw Error('Invalid responsive stage');
const sweep = responsive && new (require('./responsive-admin-sweep.cjs').Sweep)(responsive);

const ownerEmail = 'owner@example.test';
const readerEmail = 'reader@example.test';
const otherEmail = 'other@example.test';
const bookId = '7ac71224-d4f2-4157-a906-e5ef927269a2';
const paperId = 'f970e9de-ff81-43e6-94ca-4361ff0c9c40';
const giftLink = 'https://gift.example.test/book';
const hash = input => createHash('sha256').update(input).digest('hex');

async function signIn(page, origin, data, email) {
  if(sweep) {
    const headers={Origin:origin};
    const request=await page.request.post(origin+'/api/login/request',{headers,data:{email}});
    assert.equal(request.status(),200);
    const {challenge}=await request.json();
    const {code}=JSON.parse(await readFile(join(data,'demo-mail',hash(email)+'.json'),'utf8'));
    const verified=await page.request.post(origin+'/api/login/verify',{headers,data:{challenge,code}});
    assert.deepEqual(await verified.json(),{email});
    return;
  }

  await page.goto(origin + '/account');
  await page.locator('#customer-email').fill(email);
  await page.getByRole('button',{name:'Получить код',exact:true}).click();
  await page.locator('#customer-code').waitFor();
  const {code} = JSON.parse(await readFile(join(data,'demo-mail',hash(email)+'.json'),'utf8'));
  await page.locator('#customer-code').fill(code);
  await page.getByRole('button',{name:'Войти',exact:true}).click();
  await page.getByRole('heading',{name:'Мои подарки',exact:true}).waitFor();
}

function seed(data, fixture) {
  execFileSync(process.env.PYTHON || '.venv/bin/python',['-c',[
    'import base64, json, sqlite3, sys, time',
    'f = json.load(sys.stdin)',
    'pdf = base64.b64decode(f["pdf"])',
    'with sqlite3.connect(sys.argv[1]) as db:',
    '    db.execute("INSERT INTO settings VALUES (?,?)", ("admin_setup", f["setup"] + ":" + str(int(time.time()) + 600)))',
    '    for email, identifier, hero, created in f["books"]:',
    '        db.execute("INSERT INTO book_briefs VALUES (?,?,?,?,?)", (email, identifier, hero, created, json.dumps({"recipient":"self", "hero":hero, "character":"Тестовая анкета","age":"28","appearance":"Рыжая коса","magic":"Свет звёзд"})))',
    '    for email, identifier, hero, created in f["papers"]:',
    '        content = {"pdf": f["pdf"], "pages": [{"text":"Тестовая газетная полоса", "jpeg":f["jpeg"]}]}',
    '        db.execute("INSERT INTO orders VALUES (?,?,?,?,?,?)", (email, identifier, hero, "christmas", created, json.dumps(content)))',
    '    db.execute("INSERT INTO book_sources VALUES (?,?,0,?,?,?)", (*f["book"], "Материалы.pdf", "application/pdf", pdf))',
    '    db.execute("INSERT INTO book_fulfillment VALUES (?,?,?,?,?,?,?)", (*f["sent"], "sent", 1, int(time.time()), "", pdf))',
    '    db.execute("INSERT INTO book_fulfillment VALUES (?,?,?,?,?,?,?)", (*f["inProgress"], "in_progress", 1, int(time.time()), "", None))'
  ].join('\n'),join(data,'demo.sqlite3')],{input:JSON.stringify(fixture)});
}

async function assertRestricted(page, origin) {
  await page.goto(origin+'/admin');
  await page.getByRole('heading',{name:'Вход владельца'}).waitFor();
  assert.equal(await page.locator('#nav-stats').count(),0);
  for (const [kind,data] of [
    ['statistics',{}], ['customers',{}], ['customer',{email:readerEmail}],
    ['book/source',{email:readerEmail,id:bookId,position:0}],
    ['book/update',{email:readerEmail,id:bookId,status:'ready',version:0}]
  ]) {
    const response = await page.request.post(origin+'/api/admin/'+kind,{headers:{Origin:origin},data});
    assert.equal(response.status(),404,kind);
  }
}

async function download(page, trigger) {
  const [file] = await Promise.all([page.waitForEvent('download'),trigger.click()]);
  assert.match(file.suggestedFilename(),/\.pdf$/i);
  return readFile(await file.path());
}

withDemo(async (browser, origin, data) => {
  const contexts = [];
  async function newPage() {
    const context = await browser.newContext({viewport:{width:1200,height:825},reducedMotion:'reduce'});
    contexts.push(context);
    await context.route('**/*',route=>new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(sweep ? 40000 : 12000);
    return page;
  }

  try {
    const admin = await newPage();
    const reader = await newPage();
    const other = await newPage();
    await assertRestricted(reader,origin);
    if(sweep) await sweep.capture(reader,'admin-locked');
    await signIn(admin,origin,data,ownerEmail);
    await signIn(reader,origin,data,readerEmail);
    await signIn(other,origin,data,otherEmail);

    const artwork = await admin.context().newPage();
    await artwork.setContent('<h1>Синтетический подарок</h1>');
    const pdf = await artwork.pdf({format:'A4'});
    const jpeg = await artwork.screenshot({type:'jpeg'});
    await artwork.close();
    const setup = randomBytes(16).toString('hex');
    // The selected date in Moscow starts at 21:00 UTC on the previous date.
    const start = Date.parse('2026-02-10T21:00:00Z') / 1000;
    const sentId = '0b0ebd86-ec60-4f66-9757-fa40fca85e19';
    const inProgressId = '12be3370-00c2-4ad1-8603-4fdf91cccd5a';
    seed(data,{
      setup:hash(setup), pdf:pdf.toString('base64'), jpeg:jpeg.toString('base64'),
      book:[readerEmail,bookId], sent:[otherEmail,sentId], inProgress:[otherEmail,inProgressId],
      books:[[readerEmail,bookId,'Мария Ветрова',start],
        [otherEmail,sentId,'Олег Лучин',start+86399],
        [otherEmail,inProgressId,'Кирилл Вишнёв',start+86400]],
      papers:[[readerEmail,paperId,'Ирина Северова',start],
        [otherEmail,'b259702b-c89a-4ff7-bf56-eb4ca70d67d6','Лея Морозова',start-1]]
    });
    await assertRestricted(other,origin);
    await assertRestricted(admin,origin);

    const cdp = await admin.context().newCDPSession(admin);
    await cdp.send('WebAuthn.enable');
    await cdp.send('WebAuthn.addVirtualAuthenticator',{options:{
      protocol:'ctap2',transport:'internal',hasResidentKey:true,hasUserVerification:true,
      isUserVerified:true,automaticPresenceSimulation:true
    }});
    if(sweep) await sweep.capture(admin,'admin-setup');
    await admin.locator('#setup-code').fill(setup);
    await admin.locator('#create-passkey').click();
    await admin.getByRole('heading',{name:'Сводка по заказам'}).waitFor();

    await admin.locator('#stats-products h3').first().waitFor();
    await admin.locator('#stats-from').fill('2026-02-11');
    await admin.locator('#stats-to').fill('2026-02-11');
    await admin.locator('#stats-tools button[type=submit]').click();
    await admin.getByRole('heading',{name:'Газеты · 1',exact:true}).waitFor();
    await admin.getByRole('heading',{name:'Книги · 2',exact:true}).waitFor();
    assert.deepEqual(await admin.locator('#stats-books strong').allTextContents(),['1','0','0','1']);
    await admin.locator('#stats-from').fill('2026-02-12');
    await admin.locator('#stats-tools button[type=submit]').click();
    await admin.getByText('Проверьте даты периода.',{exact:true}).waitFor();
    if(sweep) await sweep.capture(admin,'admin-stats-error');
    await admin.locator('#stats-all').click();
    await admin.getByRole('heading',{name:'Газеты · 2',exact:true}).waitFor();
    await admin.getByRole('heading',{name:'Книги · 3',exact:true}).waitFor();
    if(sweep) {
      await sweep.capture(admin,'admin-stats');
      await admin.locator('#nav-books').click();
      await admin.locator('#book-queue-list .row').first().waitFor();
      await sweep.capture(admin,'admin-book-queue');
    }
    await admin.locator('#nav-clients').click();
    for (const query of [readerEmail.toUpperCase(),bookId,paperId,'МАРИЯ ВЕТРОВА','ИРИНА СЕВЕРОВА']) {
      await admin.locator('#query').fill(query);
      const response = admin.waitForResponse(result=>result.url() === origin+'/api/admin/customers');
      await admin.locator('#search button[type=submit]').click();
      assert.deepEqual((await (await response).json()).customers.map(item=>item.email),[readerEmail],query);
    }
    if(sweep) await sweep.capture(admin,'admin-customers');
    await admin.locator('#customers').getByRole('button',{name:new RegExp(readerEmail)}).click();
    const bookRow = admin.locator('#customer-briefs').getByRole('button',{name:/Мария Ветрова/});
    assert.match(await bookRow.innerText(),/Новый[\s\S]*Исходные файлы: 1/);
    const paperRow = admin.locator('#customer-orders').getByRole('button',{name:/Ирина Северова/});
    assert.match(await paperRow.innerText(),/Сохранена · PDF/);
    await paperRow.click();
    if(sweep) { await admin.locator('#download').waitFor(); await sweep.capture(admin,'admin-newspaper-reader'); }
    assert.deepEqual(await download(admin,admin.locator('#download')),pdf);
    await admin.locator('#back-customer').click();
    await bookRow.click();
    // Existing orders use the original questionnaire and must remain readable.
    await admin.locator('#answers').getByText(/Свет звёзд/).waitFor();
    assert.match(await admin.locator('#answers').innerText(),/28/);
    assert.match(await admin.locator('#answers').innerText(),/Рыжая коса/);
    if(sweep) { await admin.locator('#book-editor').waitFor(); await sweep.capture(admin,'admin-book-editor'); }
    assert.deepEqual(await download(admin,admin.getByRole('button',{name:'Скачать Материалы.pdf'})),pdf);

    await admin.locator('#publish-book').click();
    await admin.getByText('Прикрепите PDF, чтобы открыть выдачу книги.',{exact:true}).waitFor();
    await admin.locator('#book-ready-file').setInputFiles({name:'Готовая книга.pdf',mimeType:'application/pdf',buffer:pdf});
    await admin.locator('#publish-book').click();
    await admin.getByText('Книга доступна в кабинете клиента.',{exact:true}).waitFor();
    await admin.locator('#book-gift-url').fill(giftLink);
    await admin.getByRole('button',{name:'Сохранить изменения',exact:true}).click();
    await admin.getByText(/Изменения сохранены/).waitFor();
    assert.equal((await readdir(data)).some(name=>name.endsWith('.eml')),false);
    const letter = join(data,'book-delivery-'+bookId+'.eml');
    const send = admin.locator('#send-book');
    await mkdir(letter);
    try {
      const result = admin.waitForResponse(response=>response.url() === origin+'/api/admin/book/send');
      await send.click();
      assert.equal((await result).status(),502);
      await admin.getByText('Письмо не отправлено. Попробуйте ещё раз.',{exact:true}).waitFor();
      await admin.locator('#refresh-book').click();
      await admin.getByText('Почта отклонила письмо. Можно повторить отправку.',{exact:true}).waitFor();
      const savedAfterFailure = await reader.request.get(origin+'/api/book-briefs/'+bookId);
      assert.equal((await savedAfterFailure.json()).status,'ready');
      const pdfAfterFailure = await reader.request.get(origin+'/api/book-briefs/'+bookId+'/pdf');
      assert.deepEqual(await pdfAfterFailure.body(),pdf);
      assert.equal(await send.isEnabled(),true);
    } finally {
      await rmdir(letter);
    }
    await send.click();
    await admin.getByText(/^Письмо отправлено /).waitFor();
    assert.match(await readFile(letter,'utf8'),new RegExp('To: '+readerEmail));
    assert.equal(await send.isVisible(),false);
    await admin.locator('#nav-stats').click();
    await admin.getByRole('heading',{name:'Книги · 3',exact:true}).waitFor();
    assert.deepEqual(await admin.locator('#stats-books strong').allTextContents(),['0','1','0','2']);

    await reader.goto(origin+'/account');
    const saved = reader.getByRole('link',{name:/Мария Ветрова/});
    assert.match(await saved.innerText(),/Отправлен/);
    await saved.click();
    await reader.locator('#book-saved-answers').getByText(/Свет звёзд/).waitFor();
    assert.match(await reader.locator('#book-saved-answers').innerText(),/28/);
    assert.match(await reader.locator('#book-saved-answers').innerText(),/Рыжая коса/);
    assert.deepEqual(await download(reader,reader.locator('#book-customer-pdf')),pdf);
    assert.equal(await reader.getByRole('link',{name:'Открыть подарочную ссылку',exact:true}).getAttribute('href'),giftLink);
    const forbidden = await other.request.get(origin+'/api/book-briefs/'+bookId+'/pdf');
    assert.equal(forbidden.status(),404);

    await admin.locator('#logout').click();
    await admin.locator('#use-passkey').waitFor();
    if(sweep) await sweep.capture(admin,'admin-passkey-login');
    await assertRestricted(admin,origin);
    await admin.locator('#use-passkey').click();
    await admin.getByRole('heading',{name:'Сводка по заказам'}).waitFor();
    if(sweep) await sweep.finish();
    console.log('Admin: passkey enrollment and login, guest/customer roles, search, period, statuses, files, manual delivery and retry after a confirmed mail failure');
  } finally {
    await Promise.all(contexts.map(context=>context.close()));
  }
},{adminEmail:ownerEmail}).catch(error=>{console.error(error);process.exitCode=1;});
