// ============================================================
// hardware.js  —  scanner folder + external camera for SMR
// Load it at the very end of index.html, after the main script:
//     <script src="hardware.js"></script>
// It adds a "Hardware input" box under the "Student papers" typed-answers box
// and puts the pages into the existing #agPaperFiles input, so the old
// "Read & Grade All" code works unchanged.
// ============================================================
(function () {
  'use strict';

  var anchor = document.getElementById('agTyped');
  if (!anchor || document.getElementById('hwBox')) return;   // not the teacher page, or already added

  var hwFiles = [];
  var hwSeen = {};
  var hwDirHandle = null;
  var hwStream = null;

  function $(id) { return document.getElementById(id); }
  function esc(v) {
    return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function say(msg, type) {
    if (typeof window.toast === 'function') window.toast(msg, type || 'info');
    else alert(msg);
  }

  // ---------- build the UI ----------
  var box = document.createElement('div');
  box.id = 'hwBox';
  box.style.cssText = 'margin-top:12px;padding:10px;background:#eefaf3;border-radius:6px;border-left:3px solid #00b894;';
  box.innerHTML =
    '<p style="margin:0 0 6px;font-size:13px;font-weight:bold;">\uD83D\uDDA8\uFE0F Hardware input (scanner / USB camera)</p>' +
    '<button id="hwBtnImport" style="width:auto;background:#00b894;color:white;padding:8px 14px;">\uD83D\uDCC2 Import new scans from folder</button> ' +
    '<button id="hwBtnFolder" style="width:auto;background:#5a6b82;color:white;padding:8px 14px;">Change folder</button>' +
    '<div style="margin-top:10px;">' +
      '<select id="hwCamSelect" style="width:100%;max-width:340px;padding:6px;"><option value="">-- detect cameras first --</option></select> ' +
      '<button id="hwBtnDetect" style="width:auto;background:#5a6b82;color:white;padding:8px 14px;">Detect cameras</button> ' +
      '<button id="hwBtnStart" style="width:auto;background:#1a73e8;color:white;padding:8px 14px;">\u25B6 Start</button> ' +
      '<button id="hwBtnCapture" style="width:auto;background:#6c5ce7;color:white;padding:8px 14px;">\uD83D\uDCF8 Capture page</button> ' +
      '<button id="hwBtnStop" style="width:auto;background:#e74c3c;color:white;padding:8px 14px;">\u25A0 Stop</button>' +
    '</div>' +
    '<video id="hwVideo" autoplay playsinline style="display:none;max-width:100%;max-height:320px;margin-top:8px;border-radius:8px;"></video>' +
    '<canvas id="hwCanvas" style="display:none;"></canvas>' +
    '<div id="hwList" style="margin-top:8px;font-size:13px;"></div>';
  anchor.parentNode.insertBefore(box, anchor.nextSibling);

  $('hwBtnImport').addEventListener('click', importFolder);
  $('hwBtnFolder').addEventListener('click', changeFolder);
  $('hwBtnDetect').addEventListener('click', listCameras);
  $('hwBtnStart').addEventListener('click', startCam);
  $('hwBtnCapture').addEventListener('click', capture);
  $('hwBtnStop').addEventListener('click', stopCam);

  // ---------- list of hardware pages ----------
  function render() {
    var el = $('hwList');
    if (!hwFiles.length) { el.innerHTML = ''; return; }
    el.innerHTML = '<b>' + hwFiles.length + ' hardware page(s) added to the papers list</b> ' +
      '<button id="hwBtnClear" style="width:auto;margin:0 0 0 8px;padding:4px 10px;background:#e74c3c;color:white;font-size:12px;">Clear</button>' +
      '<div style="color:#666;">' + hwFiles.map(function (f) { return esc(f.name); }).join(', ') + '</div>';
    $('hwBtnClear').addEventListener('click', clearAll);
  }

  // put a file into the existing paper input (keeps files already chosen there)
  function push(file) {
    var inp = $('agPaperFiles');
    if (!inp) return;
    var dt = new DataTransfer();
    Array.prototype.slice.call(inp.files).forEach(function (f) { dt.items.add(f); });
    dt.items.add(file);
    inp.files = dt.files;
    hwFiles.push(file);
  }

  function clearAll() {
    var inp = $('agPaperFiles');
    if (inp) {
      var dt = new DataTransfer();
      Array.prototype.slice.call(inp.files).forEach(function (f) {
        if (hwFiles.indexOf(f) === -1) dt.items.add(f);
      });
      inp.files = dt.files;
    }
    hwFiles = [];
    render();
  }

  // ---------- scanner folder ----------
  function changeFolder() { hwDirHandle = null; hwSeen = {}; importFolder(); }

  async function importFolder() {
    if (!window.showDirectoryPicker) {
      say('Folder import needs Chrome or Edge on a computer.', 'warning');
      return;
    }
    try {
      if (!hwDirHandle) hwDirHandle = await window.showDirectoryPicker({ mode: 'read' });
      var added = 0;
      for await (var entry of hwDirHandle.values()) {
        if (entry.kind !== 'file') continue;
        if (!/\.(jpe?g|png|webp|bmp)$/i.test(entry.name)) continue;
        var f = await entry.getFile();
        var key = f.name + '|' + f.size + '|' + f.lastModified;
        if (hwSeen[key]) continue;
        hwSeen[key] = 1;
        push(f);
        added++;
      }
      render();
      say(added ? added + ' new scan(s) imported.' : 'No new scans in the folder.', added ? 'success' : 'info');
    } catch (e) {
      if (e.name !== 'AbortError') say('Folder import failed: ' + e.message, 'error');
    }
  }

  // ---------- external camera ----------
  async function listCameras() {
    try {
      var tmp = await navigator.mediaDevices.getUserMedia({ video: true });   // lets the browser show device names
      tmp.getTracks().forEach(function (t) { t.stop(); });
      var devs = await navigator.mediaDevices.enumerateDevices();
      var sel = $('hwCamSelect');
      sel.innerHTML = '';
      devs.filter(function (d) { return d.kind === 'videoinput'; }).forEach(function (d, i) {
        var o = document.createElement('option');
        o.value = d.deviceId;
        o.textContent = d.label || ('Camera ' + (i + 1));
        sel.appendChild(o);
      });
      if (!sel.options.length) say('No camera found.', 'warning');
    } catch (e) { say('Camera error: ' + e.message, 'error'); }
  }

  async function startCam() {
    stopCam();
    var id = $('hwCamSelect').value;
    try {
      hwStream = await navigator.mediaDevices.getUserMedia({
        video: id ? { deviceId: { exact: id }, width: { ideal: 1920 }, height: { ideal: 1080 } }
                  : { width: { ideal: 1920 }, height: { ideal: 1080 } }
      });
      var v = $('hwVideo');
      v.srcObject = hwStream;
      v.style.display = 'block';
    } catch (e) { say('Could not start camera: ' + e.message, 'error'); }
  }

  function stopCam() {
    if (hwStream) { hwStream.getTracks().forEach(function (t) { t.stop(); }); hwStream = null; }
    var v = $('hwVideo');
    if (v) { v.srcObject = null; v.style.display = 'none'; }
  }

  function capture() {
    var v = $('hwVideo'), c = $('hwCanvas');
    if (!hwStream || !v.videoWidth) { say('Start the camera first.', 'info'); return; }
    c.width = v.videoWidth; c.height = v.videoHeight;
    c.getContext('2d').drawImage(v, 0, 0);
    c.toBlob(function (blob) {
      push(new File([blob], 'hw_' + Date.now() + '.jpg', { type: 'image/jpeg' }));
      render();
      say('Page captured (' + hwFiles.length + ' total).', 'success');
    }, 'image/jpeg', 0.9);
  }
})();