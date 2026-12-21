// ==UserScript==
// @name         Tritox - New Leads Phone Export
// @namespace    https://tritoxtechnologies.com/
// @version      1.1.0
// @description  Export NEW-stage names and primary phone numbers to sheet columns A, D and M.
// @match        https://app.agencyzoom.com/referral/pipeline*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(() => {
  'use strict';

  if (window.top !== window.self) return;

  let ACCOUNTS = [];
  let runURL = '';
  let runStage = 'NEW';
  const stageName = () => running ? runStage : $('#tx-stage').value;
  const currentFilter = () => clean(document.querySelector('#currentPipelineFilter .editing_filter_name')?.textContent);

  if (!location.pathname.startsWith('/referral/pipeline')) return;
  if (document.getElementById('tritox-phone-export-panel')) return;

  const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function workflowIsCorrect() {
    return location.pathname.startsWith('/referral/pipeline') && !!getSelectedColumn() &&
      (!running || (location.href === runURL && currentFilter() === ACCOUNTS[0]?.filter));
  }

  function getSelectedColumn() {
    const columns = [...document.querySelectorAll('.dd-column')];
    const matches = columns.filter(col => col.getClientRects().length && clean(col.querySelector('.dd-header h2')?.textContent).toLowerCase() === stageName().toLowerCase());
    return matches.length === 1 ? matches[0] : null;
  }

  function arrowAvailable(column, direction) {
    const arrow = column?.querySelector(`.dd-pagination a.${direction}.paging`);
    return !!arrow && !arrow.classList.contains('inactive') &&
      arrow.getAttribute('aria-disabled') !== 'true';
  }

  function pageInfo(column = getSelectedColumn()) {
    if (!column) return null;
    const text = clean(column.querySelector('.dd-pagination span')?.textContent);
    const m = text.match(/^(\d+)\s*\/\s*(\d+)$/);
    if (m && Number(m[1]) > 0 && Number(m[2]) > 0)
      return { page: Number(m[1]), pages: Number(m[2]) };
    // AgencyZoom can omit pagination entirely for a single or empty page.
    if (!arrowAvailable(column, 'prev') && !arrowAvailable(column, 'next'))
      return { page: 1, pages: 1 };
    return null;
  }

  function cardRows(column = getSelectedColumn()) {
    if (!column) return [];
    return [...column.querySelectorAll('.dd-cards .dd-card')]
      .map((card) => {
        const name = clean(card.querySelector('a.customer')?.textContent);
        const id = clean(card.dataset.id || card.querySelector('a.customer')?.getAttribute('rel'));
        const href = card.querySelector('a.customer')?.getAttribute('href') || '';
        return { id, name, href };
      })
      .filter((x) => x.name);
  }

  function pageSignature(column = getSelectedColumn()) {
    if (!column) return '';
    const info = pageInfo(column);
    const ids = cardRows(column).map((x) => x.id || x.name).join('|');
    return `${info?.page ?? '?'}:${info?.pages ?? '?'}:${ids}`;
  }

  async function waitFor(condition, timeout = 30000, interval = 200, message = 'Timed out waiting for AgencyZoom.') {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (stopped) throw new Error('Stopped by user.');
      try {
        const value = condition();
        if (value) return value;
      } catch (_) {}
      await pause(interval);
    }
    throw new Error(message);
  }

  async function waitForFilterLoaded(filterName) {
    let signature = '', stableSince = Date.now();
    const started = Date.now();
    await waitFor(() => {
      if (clean(document.querySelector('#currentPipelineFilter .editing_filter_name')?.textContent) !== filterName) return false;
      const col = getSelectedColumn();
      if (!col || !pageInfo(col) || columnBusy(col)) {
        stableSince = Date.now(); return false;
      }
      const sig = pageSignature(col);
      if (sig !== signature) { signature = sig; stableSince = Date.now(); }
      // Identical cards (including two empty accounts) are valid after switching.
      return Date.now() - started >= 1800 && Date.now() - stableSince >= 1200;
    }, 30000, 200, `The Selected column did not finish loading for ${filterName}.`);
  }

  async function selectFilter(filterName) {
    if (currentFilter() !== filterName || location.href !== runURL)
      throw Error('Restore the original pipeline and filter, then click Resume.');
    await waitForFilterLoaded(filterName);
  }

  function columnBusy(col) {
    if (!col) return true;
    return col.getAttribute('aria-busy') === 'true' ||
      [...col.querySelectorAll('[aria-busy="true"], .loading-overlay, .spinner-border, .spinner-grow')]
        .some(el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden');
  }

  async function clickPageArrow(direction) {
    const col = getSelectedColumn();
    const before = pageInfo(col);
    if (!col || !before) throw Error('Selected column pagination was not found.');
    if (!arrowAvailable(col, direction)) return false;
    const filter = clean(document.querySelector('#currentPipelineFilter .editing_filter_name')?.textContent);
    const cardsKey = column => cardRows(column).map(row => row.id || row.name).join('|');
    const oldCards = cardsKey(col);
    const step = direction === 'next' ? 1 : -1;
    let clickedAt = Date.now(), retries = 0, stableKey = '', stableSince = Date.now();
    let sawChange = false;
    col.querySelector(`.dd-pagination a.${direction}.paging`).click();
    while (Date.now() - clickedAt < 60000) {
      if (stopped) throw Error('Stopped by user.');
      if (!workflowIsCorrect() || clean(document.querySelector('#currentPipelineFilter .editing_filter_name')?.textContent) !== filter)
        throw Error('Pipeline or filter changed during pagination. Restore it and click Resume.');
      const current = getSelectedColumn(), info = pageInfo(current);
      if (current && info) {
        const cards = cardsKey(current);
        const busy = columnBusy(current);
        if (info.page !== before.page || cards !== oldCards || busy) sawChange = true;
        // Never accept an accidental double page advance and silently skip leads.
        const expected = Math.max(1, Math.min(before.page + step, info.pages));
        if (info.page > before.page + 1 || (direction === 'prev' && info.page < before.page - 1 && info.page !== info.pages))
          throw Error('Pagination jumped more than one page. Rows retained; click Resume to return to the saved page.');
        const moved = info.page === expected && (info.page !== before.page || info.pages < before.pages);
        // Page labels can update before cards. Wait for the cards as well.
        if (moved && cards !== oldCards && !busy) {
          const key = `${info.page}:${cards}`;
          if (key !== stableKey) { stableKey = key; stableSince = Date.now(); }
          if (Date.now() - stableSince >= 1200) return true;
        } else { stableKey = ''; stableSince = Date.now(); }
        // Retry only an unchanged, idle page, once. A page that has started
        // changing receives more time, not another click.
        if (!sawChange && !busy && retries === 0 && Date.now() - clickedAt >= 30000 &&
            info.page === before.page && cards === oldCards && arrowAvailable(current, direction)) {
          retries++;
          setStatus('Page click did not take effect. Retrying once; collected rows are safe…');
          current.querySelector(`.dd-pagination a.${direction}.paging`).click();
        }
      }
      await pause(200);
    }
    throw Error('Selected-stage page did not settle after 60 seconds. Rows retained; click Resume to retry from the saved page.');
  }

  async function scrapeCurrentFilter(accountCfg, globalMap) {
    await selectFilter(accountCfg.filter);
    if (!checkpoint.scan) {
      const initial = pageInfo();
      if (!initial) throw Error('Could not read the current page.');
      checkpoint.scan = {
        page: initial.page, phase: 0, steps: 0, local: new Map(),
        directions: initial.page > 1 && initial.page < initial.pages
          ? ['prev', 'next'] : [initial.page > 1 ? 'prev' : 'next']
      };
    }
    const scan = checkpoint.scan;
    // A stopped pagination request may have completed. Restore the checkpoint
    // page before resuming; previously completed contacts are never fetched again.
    let seekSteps = 0;
    while (true) {
      if (stopped) throw Error('Stopped by user.');
      const info = pageInfo();
      if (!info) throw Error('Could not read pagination while resuming.');
      const target = Math.min(scan.page, info.pages);
      if (info.page === target) break;
      if (++seekSteps > 1000 || !await clickPageArrow(info.page < target ? 'next' : 'prev'))
        throw Error('Could not return to the saved page. Keep this pipeline open and try Resume.');
    }
    // Include unfinished contacts even if a lead has since left the visible page.
    await enrichContacts([...scan.local.values()].filter(row => row.contactState === 'pending'), accountCfg.account + ' · resuming');
    for (; scan.phase < scan.directions.length; scan.phase++) {
      const direction = scan.directions[scan.phase];
      while (true) {
        if (stopped) throw Error('Stopped by user.');
        const col = await waitFor(() => getSelectedColumn(), 20000, 200, 'Selected column disappeared.');
        if (!workflowIsCorrect()) throw Error('Pipeline or filter changed. Restore it and click Resume.');
        const info = pageInfo(col);
        if (!info) throw Error('Could not read pagination.');
        scan.page = info.page;
        const newLeads = [];
        cardRows(col).forEach((lead, index) => {
          const key = lead.id ? `${accountCfg.filter}:${lead.id}` : `${accountCfg.filter}:name:${lead.name}`;
          if (!scan.local.has(key)) {
            const row = {...lead, account:accountCfg.account, page:info.page, index, contactState:'pending'};
            scan.local.set(key, row);
            globalMap.set(key, row);
            newLeads.push(row);
          }
        });
        refreshExport();
        await enrichContacts(newLeads, `${accountCfg.account} · page ${info.page}/${info.pages}`);
        if (stopped) throw Error('Stopped by user.');
        if (!arrowAvailable(getSelectedColumn(), direction)) break;
        if (++scan.steps > 1000) throw Error('Page navigation limit reached.');
        if (!await clickPageArrow(direction)) break;
      }
    }
    return scan.local.size;
  }


  function readContact(doc) {
    // Read the primary Phone label; never substitute Secondary Phone.
    const label = [...doc.querySelectorAll('label')].find(el => /^(phone|primary phone|phone number|mobile|mobile number)\s*:?$/i.test(clean(el.textContent)));
    const associated = label?.htmlFor ? doc.getElementById(label.htmlFor) : null;
    const field = associated || label?.closest('.form-group, .az-form-group')?.querySelector('input:not([type="hidden"])') ||
      doc.querySelector('#customerreferral-phone, #customerreferral-phone1, #customerreferral-mobile');
    if (!field || !('value' in field)) return null;
    return { phone: clean(field.value) };
  }

  function detailURL(lead) {
    let id = clean(lead.id);
    if (!/^\d+$/.test(id) && lead.href) {
      const link = new URL(lead.href, location.origin);
      if (link.origin === location.origin) id = link.searchParams.get('id') || '';
    }
    if (!/^\d+$/.test(id)) throw new Error('No numeric lead ID on card.');
    const url = new URL('/referral/detail-tab', location.origin);
    url.searchParams.set('id', id);
    return url.href;
  }

  async function loadContact(lead) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    const stopPoll = setInterval(() => { if (stopped) controller.abort(); }, 150);
    try {
      const response = await fetch(detailURL(lead), {
        method: 'GET', credentials: 'same-origin', signal: controller.signal,
        headers: { 'X-Requested-With': 'XMLHttpRequest', 'Accept': 'text/html' }
      });
      if (!response.ok) throw new Error(`Detail request returned HTTP ${response.status}.`);
      const contact = readContact(new DOMParser().parseFromString(await response.text(), 'text/html'));
      if (!contact) throw new Error('Primary Phone field was not recognized. It was left blank; share the Phone field inspection if this repeats.');
      return contact;
    } catch (err) {
      if (stopped) throw new Error('Stopped by user.');
      if (err.name === 'AbortError') throw new Error('Detail request timed out after 10 seconds.');
      throw err;
    } finally { clearTimeout(timer); clearInterval(stopPoll); }
  }

  async function enrichContacts(leads, label = '') {
    for (let offset = 0; offset < leads.length; offset += 3) {
      if (stopped) throw new Error('Stopped by user.');
      const batch = leads.slice(offset, offset + 3);
      setStatus(`${label}: reading contacts ${Math.min(offset + 3, leads.length)}/${leads.length} on this page · ${detailIssues.length} failures…`);
      const results = await Promise.all(batch.map(async lead => {
        if (detailsDisabled) {
          lead.phone = '';
          lead.contactState = stopped ? 'pending' : 'failed';
          detailIssues.push(`${lead.account} | ${lead.name}: detail lookup skipped after repeated failures.`);
          return false;
        }
        try {
          const key = detailURL(lead);
          if (!contactCache.has(key)) contactCache.set(key, loadContact(lead));
          Object.assign(lead, await contactCache.get(key));
          lead.contactState = 'complete';
          return true;
        } catch (err) {
          try { contactCache.delete(detailURL(lead)); } catch (_) {}
          if (stopped) { lead.contactState = 'pending'; return false; }
          lead.phone = '';
          lead.contactState = stopped ? 'pending' : 'failed';
          detailIssues.push(`${lead.account} | ${lead.name} | ID ${lead.id || 'unknown'}: ${err.message}`);
          return false;
        }
      }));
      refreshExport();
      if (stopped) throw new Error('Stopped by user.');
      for (const ok of results) consecutiveFailures = ok ? 0 : consecutiveFailures + 1;
      // Do not wait through hundreds of failures if the session/endpoint is unavailable.
      if (consecutiveFailures >= 6) detailsDisabled = true;
      $('#tx-issues').textContent = detailIssues.join('\n');
      $('#tx-issues').style.display = detailIssues.length ? 'block' : 'none';
    }
  }

  // Prevent contact values from becoming spreadsheet formulas when pasted/imported.
  const sheetCell = value => /^[=+@-]/.test(String(value)) ? "'" + value : value;

  const launcher = document.createElement('button');
  launcher.id = 'tritox-phone-export-launcher';
  launcher.type = 'button';
  launcher.textContent = 'Collect Leads';
  launcher.style.cssText = 'position:fixed;left:335px;top:18px;z-index:2147483647;border:0;border-radius:8px;padding:10px 16px;background:#245be0;color:#fff;font:bold 14px Arial;cursor:pointer;box-shadow:0 2px 8px #0002';
  document.body.appendChild(launcher);

  const panel = document.createElement('section');
  panel.id = 'tritox-phone-export-panel';
  panel.style.cssText = 'display:none;position:fixed;right:16px;top:75px;width:390px;max-height:86vh;overflow:auto;z-index:2147483647;background:#fff;color:#172b4d;border:2px solid #245be0;border-radius:12px;padding:16px;box-shadow:0 6px 30px #0004;font:14px/1.45 Arial';
  panel.innerHTML = `
    <div style="font-weight:700;font-size:16px;margin-bottom:8px">Tritox · Leads Phone Export 1.1.0</div>
    <div style="font-size:12px;color:#596b86;margin-bottom:12px">Selected pipeline/filter · Choose a stage below</div>
    <label>Column to collect<br>
      <select id="tx-stage" style="width:100%;padding:8px;margin:4px 0 12px">
        <option value="NEW">NEW (Collect new leads)</option>
        <option value="New - Info Updated">New - Info Updated</option>
        <option value="REQUOTES">REQUOTES</option>
      </select>
    </label>
    <label>Date for Sheet A<br><input id="tx-date" type="date" style="width:100%;padding:7px;box-sizing:border-box;margin-top:4px"></label>
    <div style="margin:12px 0;padding:10px;background:#f3f6fc;border-radius:8px;font-size:12px">
      Reads only the selected stage in your current pipeline and filter.<br>
      All pages in this stage are included. Keep the pipeline and filter unchanged.
    </div>
    <div style="display:flex;gap:8px;flex-wrap:wrap">
      <button id="tx-start" type="button">Collect Leads</button>
      <button id="tx-resume" type="button" disabled>Resume</button>
      <button id="tx-stop" type="button" disabled>Stop</button>
      <button id="tx-close" type="button">Close</button>
    </div>
    <p id="tx-status" style="min-height:42px;color:#245be0">Ready.</p>
    <div style="display:flex;gap:8px;flex-wrap:wrap">
      <button id="tx-copy" type="button" disabled>Copy for Sheet</button>
      <button id="tx-csv" type="button" disabled>Download CSV</button>
    </div>
    <p id="tx-progress" style="font-size:12px;color:#596b86"></p>
    <pre id="tx-issues" style="display:none;white-space:pre-wrap;max-height:160px;overflow:auto;color:#a23420;font-size:11px"></pre>
    <textarea id="tx-output" readonly rows="5" style="display:none;width:100%;box-sizing:border-box;margin-top:10px"></textarea>
    <small style="display:block;margin-top:10px;color:#596b86">Output is 13 columns: A = Date, D = Lead Name, M = Mobile number. All other columns are blank. Missing values stay blank. Detail failures appear below.</small>
  `;
  document.body.appendChild(panel);

  launcher.onclick = () => {
    panel.style.display = panel.style.display === 'none' ? 'block' : 'none';
  };

  const $ = (s) => panel.querySelector(s);
  const today = new Date();
  $('#tx-date').value = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;

  let running = false;
  let stopped = false;
  let exportRows = [];
  let collected = new Map();
  let runDate = '';
  let checkpoint = null;
  let detailIssues = [];
  let contactCache = new Map();
  let consecutiveFailures = 0;
  let detailsDisabled = false;

  function refreshExport() {
    const order = new Map(ACCOUNTS.map((cfg, i) => [cfg.account, i]));
    exportRows = [...collected.values()]
      .sort((a,b) => order.get(a.account) - order.get(b.account) || a.page - b.page || a.index - b.index)
      .map(lead => [runDate, '', '', lead.name, '', '', '', '', '', '', '',
        '', lead.phone || ''].map(sheetCell));
    $('#tx-copy').disabled = !exportRows.length;
    $('#tx-csv').disabled = !exportRows.length;
    const pending = [...collected.values()].filter(lead => lead.contactState === 'pending').length;
    $('#tx-progress').textContent = `${exportRows.length} captured rows available. ${pending} phone lookups unfinished; those numbers may be blank. Copy includes all captured rows each time.`;
    $('#tx-issues').textContent = detailIssues.join('\n');
    $('#tx-issues').style.display = detailIssues.length ? 'block' : 'none';
  }

  function setStatus(text) {
    $('#tx-status').textContent = text;
  }

  $('#tx-close').onclick = () => { panel.style.display = 'none'; };
  $('#tx-stop').onclick = () => { stopped = true; setStatus('Stopping…'); };

  async function runCollection(resume) {
    if (running) return;
    if (resume && !checkpoint) return;
    if (resume) $('#tx-stage').value = checkpoint.stage;
    if (!workflowIsCorrect()) { setStatus('The selected column was not found. Open the correct pipeline and choose a column.'); return; }
    if (!resume) {
      if (!$('#tx-date').value) { setStatus('Choose the sheet date first.'); return; }
      if (collected.size && !confirm('Start a new run and clear the collected rows? Copy or download them first if needed.')) return;
      runStage = $('#tx-stage').value;
      runURL = location.href;
      ACCOUNTS = [{filter:currentFilter(), account:currentFilter() || 'Selected filter'}];
      collected = new Map(); exportRows = []; detailIssues = [];
      contactCache.clear(); consecutiveFailures = 0; detailsDisabled = false;
      const [y,m,d] = $('#tx-date').value.split('-');
      runDate = `${m}/${d}/${y}`;
      checkpoint = { index:0, scan:null, summaries:[], stage:runStage };
    }
    running = true; stopped = false;
    $('#tx-stage').disabled = true;
    $('#tx-date').disabled = true;
    $('#tx-start').disabled = true;
    $('#tx-resume').disabled = true;
    $('#tx-stop').disabled = false;
    $('#tx-output').style.display = 'none';
    refreshExport();
    try {
      while (checkpoint.index < ACCOUNTS.length) {
        if (stopped) throw Error('Stopped by user.');
        const cfg = ACCOUNTS[checkpoint.index];
        setStatus(`${resume ? 'Resuming' : 'Collecting'} ${runStage} · ${cfg.filter}…`);
        const count = await scrapeCurrentFilter(cfg, collected);
        checkpoint.summaries.push(`${cfg.account}: ${count}`);
        checkpoint.index++;
        checkpoint.scan = null;
      }
      refreshExport();
      setStatus(`Complete: ${exportRows.length} rows ready. ${checkpoint.summaries.join(' · ')}`);
      checkpoint = null;
    } catch (err) {
      refreshExport();
      setStatus(`Stopped: ${err.message} ${exportRows.length} rows retained. Click Resume to continue, or copy/download now.`);
    } finally {
      running = false;
      $('#tx-stage').disabled = false;
      refreshExport();
      $('#tx-date').disabled = !!checkpoint;
      $('#tx-start').disabled = false;
      $('#tx-stop').disabled = true;
      $('#tx-resume').disabled = !checkpoint;
    }
  }
  $('#tx-start').onclick = () => runCollection(false);
  $('#tx-resume').onclick = () => runCollection(true);

  $('#tx-copy').onclick = async () => {
    refreshExport();
    const copiedCount = exportRows.length;
    const text = exportRows.map((row) => row.join('\t')).join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setStatus(`Copied ${copiedCount} rows. Paste into column A of an empty row.`);
    } catch (_) {
      const out = $('#tx-output');
      out.value = text;
      out.style.display = 'block';
      out.focus();
      out.select();
      setStatus('Output selected. Press Ctrl+C, then paste into column A.');
    }
  };

  $('#tx-csv').onclick = () => {
    refreshExport();
    const headers = ['Date', '', '', 'Lead', '', '', '', '', '', '', '', '', 'Mobile number'];
    const csv = [headers, ...exportRows]
      .map((row) => row.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(','))
      .join('\r\n');
    const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Tritox-${runStage.replace(/[^a-z0-9]+/gi, '-')}-Phone-${$('#tx-date').value}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  };
})();

