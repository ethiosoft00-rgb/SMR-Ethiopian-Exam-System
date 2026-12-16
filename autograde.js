// SMR auto-grading: one intake -> AI read -> review each student -> send
(function () {
  if (!document.getElementById('agDrop')) return;   // teacher page only
  if (window.pdfjsLib) pdfjsLib.GlobalWorkerOptions.workerSrc =
    'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

  var $ = function (id) { return document.getElementById(id); };
  var cards = [], seen = {}, queue = Promise.resolve(), students = [], watching = null;
  var PROMPT = 'Read this exam paper. Return ONLY JSON: {"id":"student ID or empty","answers":{"1":"A","2":"Paris"}}. ' +
    'Copy exactly what the student wrote. Never guess or correct an answer.';

  async function loadStudents() {
    var r = await supabase.from('profiles').select('id,full_name,login_id').eq('role', 'student').order('full_name');
    if (r.error) throw r.error;
    students = r.data;
  }
  async function getKeys(examId) {
    var r = await supabase.from('answer_keys').select('*').eq('exam_id', examId).order('question_number');
    if (r.error) throw r.error;
    return r.data;
  }

  // ---------- file readers: every type becomes {image} or {text} ----------
  function toJpeg(source, w, h) {
    var s = Math.min(1, 1600 / Math.max(w, h)), c = document.createElement('canvas');
    c.width = w * s; c.height = h * s;
    var x = c.getContext('2d');
    x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
    x.drawImage(source, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.85);
  }
  async function readFile(file) {
    var ext = file.name.split('.').pop().toLowerCase(), out = [], i;
    if (ext === 'pdf') {
      var pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer(), isEvalSupported: false }).promise;
      for (i = 1; i <= pdf.numPages; i++) {
        var page = await pdf.getPage(i), vp = page.getViewport({ scale: 2 }), c = document.createElement('canvas');
        c.width = vp.width; c.height = vp.height;
        await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
        out.push({ image: toJpeg(c, c.width, c.height) });
      }
    } else if (ext === 'tif' || ext === 'tiff') {
      var buf = await file.arrayBuffer();
      UTIF.decode(buf).forEach(function (ifd) {
        UTIF.decodeImage(buf, ifd);
        var cv = document.createElement('canvas'); cv.width = ifd.width; cv.height = ifd.height;
        cv.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(UTIF.toRGBA8(ifd)), ifd.width, ifd.height), 0, 0);
        out.push({ image: toJpeg(cv, cv.width, cv.height) });
      });
    } else if (ext === 'docx') {
      out.push({ text: (await mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() })).value });
    } else if (ext === 'xlsx' || ext === 'xls' || ext === 'csv') {
      var wb = XLSX.read(await file.arrayBuffer());
      var rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1 });
      if (rows.length && /id/i.test(rows[0][0])) {      // table: ID | Q1 | Q2 ...
        rows.slice(1).forEach(function (r) {
          out.push({ text: 'ID: ' + r[0] + '\n' + r.slice(1).map(function (a, n) { return (n + 1) + '.' + (a || ''); }).join(' ') });
        });
      } else out.push({ text: rows.map(function (r) { return r.join(' '); }).join('\n') });
    } else if (ext === 'txt') {
      out.push({ text: await file.text() });
    } else {
      var blob = (ext === 'heic' || ext === 'heif') ? await heic2any({ blob: file, toType: 'image/jpeg' }) : file;
      var img;
      try { img = await createImageBitmap(blob); }
      catch (e) { throw new Error('unsupported or damaged file type'); }
      out.push({ image: toJpeg(img, img.width, img.height) });
    }
    return out;
  }

  function parsePairs(text) {
    var out = {}, m, re = /(?:Q\s*)?\b(\d{1,3})\s*[.):=\-]?\s*([A-Za-z0-9]+)/g;
    while ((m = re.exec(text)) !== null) if (!out[m[1]]) out[m[1]] = m[2];
    return out;
  }
  async function analyse(part) {
    if (part.text !== undefined) {
      return part.text.split(/(?=\bID\s*[:=])/i).filter(function (b) { return b.trim(); }).map(function (b) {
        var id = b.match(/\bID\s*[:=]\s*([A-Za-z0-9\-\/_]+)/i);
        return { id: id ? id[1] : '', answers: parsePairs(id ? b.replace(id[0], '') : b) };
      });
    }
    var raw = await callGroqVision(PROMPT, part.image, 2000);
    var m = raw.replace(/<think>[\s\S]*?<\/think>/g, '').match(/\{[\s\S]*\}/);
    var j = {};
    try { j = JSON.parse(m[0]); } catch (e) { /* teacher fills it in during review */ }
    return [{ id: j.id || '', answers: j.answers || {}, image: part.image }];
  }

  // ---------- intake ----------
  function add(files) {
    var examId = $('agExam').value;
    if (!examId) { toast('Choose the exam first, then add the papers again.', 'warning'); return; }
    Array.from(files).forEach(function (file) {
      var sig = examId + file.name + file.size + file.lastModified;
      if (seen[sig]) return;
      seen[sig] = true;
      queue = queue.then(async function () {
        $('agStatus').textContent = 'Reading ' + file.name + '...';
        try {
          await loadStudents();
          var keys = await getKeys(examId);
          if (!keys.length) throw new Error('save an answer key for this exam first');
          var parts = await readFile(file);
          for (var i = 0; i < parts.length; i++) {
            (await analyse(parts[i])).forEach(function (p) { place(examId, keys, p); });
          }
          $('agStatus').textContent = 'Ready for review.';
          render();
        } catch (e) {
          delete seen[sig];
          $('agStatus').textContent = 'Ready.';
          toast(file.name + ': ' + e.message, 'error');
        }
      });
    });
  }
  function place(examId, keys, p) {
    var id = String(p.id).trim().toUpperCase();
    var st = students.filter(function (s) { return String(s.login_id).toUpperCase() === id; })[0];
    var card = st && cards.filter(function (c) { return !c.sent && c.examId === examId && c.studentId === st.id; })[0];
    if (!card) {
      card = { examId: examId, keys: keys, readId: id, studentId: st ? st.id : '', answers: {}, marks: {}, images: [] };
      cards.push(card);
    }
    merge(card, p.answers, p.image ? [p.image] : []);
  }
  function merge(card, answers, images) {
    Object.keys(answers).forEach(function (q) { if (!card.answers[q]) card.answers[q] = String(answers[q]); });
    card.images = card.images.concat(images);
    card.checked = false;
  }

  // ---------- review ----------
  function markFor(c, k) {
    if (c.marks[k.question_number] !== undefined) return c.marks[k.question_number];
    if (k.is_workout) return '';                      // teacher must mark it
    var a = normalizeAnswer(c.answers[k.question_number]);
    return a && a === normalizeAnswer(k.correct_answer) ? k.marks : 0;
  }
  function render() {
    $('agCards').innerHTML = cards.map(function (c, i) {
      if (c.sent) return '<div class="card">✅ Sent: ' + escHtml(c.sent) + '</div>';
      var total = 0, max = 0;
      var rows = c.keys.map(function (k) {
        var q = k.question_number, m = markFor(c, k);
        total += Number(m) || 0; max += k.marks;
        return '<tr><td>' + q + '</td><td><input value="' + escHtml(c.answers[q] || '') + '" onchange="AG.answer(' + i + ',' + q + ',this.value)"></td>' +
          '<td>' + escHtml(k.correct_answer) + '</td><td><input type="number" min="0" max="' + k.marks + '" value="' + m +
          '" onchange="AG.mark(' + i + ',' + q + ',this.value)"> / ' + k.marks + '</td></tr>';
      }).join('');
      var options = students.map(function (s) {
        return '<option value="' + s.id + '"' + (s.id === c.studentId ? ' selected' : '') + '>' + escHtml(s.full_name + ' (' + s.login_id + ')') + '</option>';
      }).join('');
      return '<div class="card"><h3>Review: score ' + total + ' / ' + max + '</h3><p>ID read: ' + escHtml(c.readId || 'not found') + '</p>' +
        '<select onchange="AG.student(' + i + ',this.value)"><option value="">Choose the student</option>' + options + '</select>' +
        c.images.map(function (src) { return '<img src="' + src + '" style="max-width:100%;margin-top:8px">'; }).join('') +
        '<table><tr><th>Q</th><th>Student answer</th><th>Correct</th><th>Marks</th></tr>' + rows + '</table>' +
        '<label><input type="checkbox" style="width:auto" ' + (c.checked ? 'checked' : '') + ' onchange="AG.check(' + i + ',this.checked)"> I checked this paper</label>' +
        '<button class="primary" id="agSend' + i + '" onclick="AG.send(' + i + ')">Approve &amp; Send</button>' +
        '<button class="link" onclick="AG.drop(' + i + ')">Discard</button></div>';
    }).join('');
  }

  // ---------- send one approved student ----------
  async function stitch(images) {              // all pages into one picture
    var imgs = await Promise.all(images.map(async function (s) { return createImageBitmap(await (await fetch(s)).blob()); }));
    var c = document.createElement('canvas'), y = 0;
    c.width = Math.max.apply(null, imgs.map(function (i) { return i.width; }));
    c.height = imgs.reduce(function (n, i) { return n + i.height; }, 0);
    imgs.forEach(function (i) { c.getContext('2d').drawImage(i, 0, y); y += i.height; });
    return new Promise(function (ok) { c.toBlob(ok, 'image/jpeg', 0.85); });
  }
  function must(r) { if (r.error) throw r.error; return r.data; }

  async function send(i) {
    var c = cards[i];
    if (!c.studentId) return toast('Choose the student.', 'warning');
    if (!c.checked) return toast('Tick "I checked this paper" first.', 'warning');
    if (c.keys.some(function (k) { return markFor(c, k) === ''; })) return toast('Enter marks for the workout questions.', 'warning');
    var btn = $('agSend' + i); btn.disabled = true;
    var newId = null;
    try {
      var url = null;
      if (c.images.length) {
        var path = c.studentId + '/' + Date.now() + '.jpg';
        must(await supabase.storage.from('answer-sheets').upload(path, await stitch(c.images), { contentType: 'image/jpeg' }));
        url = supabase.storage.from('answer-sheets').getPublicUrl(path).data.publicUrl;
      }
      var old = must(await supabase.from('submissions').select('id').eq('exam_id', c.examId).eq('student_id', c.studentId));
      if (old.length && !confirm('This student already has a result for this exam. Replace it?')) { btn.disabled = false; return; }
      var row = { exam_id: c.examId, student_id: c.studentId, status: 'pending', storage_path: url };
      var ins = await supabase.from('submissions').insert(row).select().single();
      if (ins.error && ins.error.code === '23505') {   // only one result allowed: remove old first
        for (var d = 0; d < old.length; d++) await remove(old[d].id);
        ins = await supabase.from('submissions').insert(row).select().single();
        old = [];
      }
      newId = must(ins).id;
      var total = 0, max = 0;
      var answers = c.keys.map(function (k) {
        var m = Math.max(0, Math.min(k.marks, Number(markFor(c, k))));
        total += m; max += k.marks;
        return { submission_id: newId, question_number: k.question_number, student_answer: c.answers[k.question_number] || '(blank)',
          is_correct: m === k.marks, awarded_marks: m, declaration: 'Reviewed by teacher.' };
      });
      must(await supabase.from('submission_answers').insert(answers));
      must(await supabase.from('submissions').update({ total_score: total, total_possible: max, status: 'graded',
        graded_at: new Date().toISOString() }).eq('id', newId));
      for (var o = 0; o < old.length; o++) await remove(old[o].id);
      var s = students.filter(function (x) { return x.id === c.studentId; })[0];
      c.sent = s.full_name + ', ' + total + ' / ' + max;
      c.images = [];
      render();
    } catch (e) {
      if (newId) await remove(newId).catch(function () {});
      btn.disabled = false;
      toast('Not saved: ' + e.message, 'error');
    }
  }
  async function remove(id) {
    must(await supabase.from('submission_answers').delete().eq('submission_id', id));
    must(await supabase.from('submissions').delete().eq('id', id));
  }

  // ---------- answer key ----------
  async function examChanged() {
    var examId = $('agExam').value, info = $('agKeyInfo');
    if (!examId) { info.className = 'msg'; return; }
    var keys = await getKeys(examId);
    info.className = 'msg ' + (keys.length ? 'ok' : 'err');
    info.textContent = keys.length ? 'Saved key: ' + keys.length + ' questions.' : 'No answer key yet. Add one below.';
    $('agKeyText').value = keys.map(function (k) { return k.question_number + '.' + k.correct_answer; }).join(' ');
  }
  async function readKey(files) {
    try {
      var found = [];
      for (var f = 0; f < files.length; f++) {
        var parts = await readFile(files[f]);
        for (var p = 0; p < parts.length; p++) {
          (await analyse(parts[p])).forEach(function (r) {
            Object.keys(r.answers).forEach(function (q) { found.push(q + '.' + r.answers[q]); });
          });
        }
      }
      $('agKeyText').value = found.join(' ');
      toast('Check the key, then press Save key.', 'info');
    } catch (e) { toast(e.message, 'error'); }
  }
  async function saveKey() {
    var examId = $('agExam').value, pairs = parsePairs($('agKeyText').value), marks = Number($('agKeyMarks').value) || 1;
    var nums = Object.keys(pairs);
    if (!examId || !nums.length) return toast('Choose the exam and enter the answers.', 'warning');
    if (!confirm('Replace the saved key with ' + nums.length + ' questions, ' + marks + ' mark(s) each?')) return;
    try {
      var old = await getKeys(examId);
      must(await supabase.from('answer_keys').delete().eq('exam_id', examId));
      must(await supabase.from('answer_keys').insert(nums.map(function (q) {
        var o = old.filter(function (k) { return k.question_number === Number(q); })[0] || {};
        return { exam_id: examId, question_number: Number(q), correct_answer: pairs[q], marks: marks,
          question_text: o.question_text || null, is_workout: !!o.is_workout };
      })));
      must(await supabase.from('exams').update({ total_marks: nums.length * marks }).eq('id', examId));
      examChanged();
    } catch (e) { toast(e.message, 'error'); }
  }

  // ---------- scanner folder ----------
  async function watch() {
    if (!window.showDirectoryPicker) return toast('Use Edge or Chrome on a computer.', 'warning');
    var dir;
    try { dir = await showDirectoryPicker(); } catch (e) { return; }
    var sizes = {}, first = true, busy = false;
    clearInterval(watching);
    async function scan() {
      if (busy) return;
      busy = true;
      try {
        for await (var h of dir.values()) {
          if (h.kind !== 'file') continue;
          var f = await h.getFile(), key = f.name + f.lastModified;
          if (first) sizes[key] = 'done';                                  // skip old files
          else if (sizes[key] !== 'done') {
            if (sizes[key] === f.size && $('agExam').value) { sizes[key] = 'done'; add([f]); }
            else sizes[key] = f.size;                                       // wait until fully written
          }
        }
        first = false;
      } finally { busy = false; }
    }
    await scan();
    watching = setInterval(scan, 3000);
    $('agStatus').textContent = 'Watching "' + dir.name + '" for new scans.';
  }

  // ---------- events ----------
  $('agFiles').onchange = $('agCam').onchange = function () { add(this.files); this.value = ''; };
  $('agDrop').ondragover = function (e) { e.preventDefault(); };
  $('agDrop').ondrop = function (e) { e.preventDefault(); add(e.dataTransfer.files); };
  document.addEventListener('paste', function (e) { if (e.clipboardData.files.length) add(e.clipboardData.files); });
  window.addEventListener('beforeunload', function (e) {
    if (cards.some(function (c) { return !c.sent; })) e.preventDefault();
  });

  window.AG = {
    examChanged: examChanged, readKey: readKey, saveKey: saveKey, watch: watch, send: send,
    answer: function (i, q, v) { var c = cards[i]; c.answers[q] = v; delete c.marks[q]; c.checked = false; render(); },
    mark: function (i, q, v) { cards[i].marks[q] = v === '' ? '' : Number(v); cards[i].checked = false; render(); },
    check: function (i, v) { cards[i].checked = v; },
    drop: function (i) { if (confirm('Discard this paper?')) { cards.splice(i, 1); seen = {}; render(); } },
    student: function (i, id) {
      var c = cards[i];
      var other = id && cards.filter(function (x) { return x !== c && !x.sent && x.examId === c.examId && x.studentId === id; })[0];
      if (other) { merge(other, c.answers, c.images); cards.splice(i, 1); }
      else { c.studentId = id; c.checked = false; }
      render();
    }
  };
})();