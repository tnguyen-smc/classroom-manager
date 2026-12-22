/**
 * Speed.gs — faster classroom and roster loading for Google Classroom Manager.
 *
 * WHY: saved copies currently live only in Drive files. Finding and reading a
 * Drive file takes a second or more, and a roster that isn't saved yet needs
 * three Google calls one after another. This file:
 *   1. Puts Google's in-memory cache in front of the Drive files.
 *   2. Asks for students, teachers and owner at the same time.
 *   3. Can load every active classroom's roster overnight (warmRosters).
 *
 * INSTALL
 *   1. In the Apps Script editor: + > Script, name it Speed, paste this in.
 *   2. In Code.gs, DELETE these four functions (this file replaces them):
 *        readCacheJson_   writeCacheJson_   clearCacheJson_   getCourseMembers
 *      Keep getCacheFile_, courseMembersCacheFile_ and everything else.
 *   3. Run testSpeed from the editor and check the log.
 *   4. Deploy > Manage deployments > Edit > New version.
 *   5. Optional: Triggers (clock icon) > Add Trigger > warmRosters,
 *      Time-driven, Day timer, 4am to 5am.
 */

var FAST_TTL_ = 21600;      // 6 hours, the longest CacheService allows
var FAST_CHUNK_ = 90000;    // CacheService allows 100 KB per entry
var FAST_MAX_CHUNKS_ = 40;

/* ---------- Saved copies: memory first, Drive second ---------- */

function readCacheJson_(name) {
  var fast = fastGet_(name);
  if (fast) return fast;
  var file = getCacheFile_(name, false);
  if (!file) return null;
  try {
    var text = file.getBlob().getDataAsString();
    if (!text) return null;
    var obj = JSON.parse(text);
    if (Object.keys(obj).length) fastPut_(name, text);
    return obj;
  } catch (err) {
    return null;
  }
}

function writeCacheJson_(name, obj) {
  var text = JSON.stringify(obj);
  try {
    var file = getCacheFile_(name, true);
    if (file) file.setContent(text);
  } catch (err) {
    // Not fatal: the next request rebuilds it.
  }
  fastPut_(name, text);
}

function clearCacheJson_(name) {
  fastDrop_(name);
  try {
    var file = getCacheFile_(name, false);
    if (file) file.setContent('{}');   // '{}' is treated as "nothing saved"
  } catch (err) { /* ignore */ }
}

function fastKey_(name) { return 'fast1_' + name; }

function fastPut_(name, text) {
  try {
    var cache = CacheService.getScriptCache(), key = fastKey_(name);
    var packed = Utilities.base64Encode(Utilities.gzip(Utilities.newBlob(text, 'text/plain', 'x')).getBytes());
    var count = Math.ceil(packed.length / FAST_CHUNK_);
    if (count > FAST_MAX_CHUNKS_) { cache.remove(key); return; }
    // Each save gets its own id, so pieces of two saves can never be mixed.
    var id = Utilities.getUuid().slice(0, 8), parts = {};
    for (var i = 0; i < count; i++) parts[key + '_' + id + '_' + i] = packed.substr(i * FAST_CHUNK_, FAST_CHUNK_);
    cache.putAll(parts, FAST_TTL_);
    cache.put(key, id + ':' + count, FAST_TTL_);
  } catch (err) {
    fastDrop_(name);   // never leave an older copy behind
  }
}

function fastGet_(name) {
  try {
    var cache = CacheService.getScriptCache(), key = fastKey_(name), head = cache.get(key);
    if (!head) return null;
    var id = head.split(':')[0], count = Number(head.split(':')[1]), keys = [];
    for (var i = 0; i < count; i++) keys.push(key + '_' + id + '_' + i);
    var got = cache.getAll(keys), packed = '';
    for (var j = 0; j < count; j++) {
      if (!got[keys[j]]) return null;
      packed += got[keys[j]];
    }
    var blob = Utilities.newBlob(Utilities.base64Decode(packed), 'application/x-gzip');
    return JSON.parse(Utilities.ungzip(blob).getDataAsString());
  } catch (err) {
    return null;
  }
}

function fastDrop_(name) {
  try { CacheService.getScriptCache().remove(fastKey_(name)); } catch (err) { /* ignore */ }
}

/* ---------- Rosters ---------- */

function getCourseMembers(courseId, forceRefresh) {
  if (!courseId) throw new Error('courseId is required');
  if (!forceRefresh) {
    var saved = readCacheJson_(courseMembersCacheFile_(courseId));
    if (saved && saved.teachers && saved.students) {
      return { teachers: saved.teachers, students: saved.students, cached: true, cachedAt: saved.cachedAt || '' };
    }
  }
  var fresh = fetchRosters_([courseId])[courseId];
  if (fresh.error) throw new Error(fresh.error);
  writeCacheJson_(courseMembersCacheFile_(courseId), fresh);
  return { teachers: fresh.teachers, students: fresh.students, cached: false, cachedAt: fresh.cachedAt };
}

/** Loads several rosters at once. Returns { courseId: {teachers, students, cachedAt} or {error} }. */
function fetchRosters_(courseIds) {
  var token = ScriptApp.getOAuthToken(), who = '(userId,courseId,profile(id,name,emailAddress))';
  var request = function (path) {
    return { url: 'https://classroom.googleapis.com/v1/courses/' + path, headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true };
  };
  var listPath = function (id, kind, pageToken) {
    return encodeURIComponent(id) + '/' + kind + '?pageSize=100&fields=' + encodeURIComponent('nextPageToken,' + kind + who) +
      (pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : '');
  };
  var out = {}, jobs = [];
  courseIds.forEach(function (id) {
    out[id] = { teachers: [], students: [], ownerId: '' };
    jobs.push({ id: id, kind: 'teachers', path: listPath(id, 'teachers') });
    jobs.push({ id: id, kind: 'students', path: listPath(id, 'students') });
    jobs.push({ id: id, kind: 'owner', path: encodeURIComponent(id) + '?fields=ownerId' });
  });

  while (jobs.length) {
    var responses = UrlFetchApp.fetchAll(jobs.map(function (j) { return request(j.path); })), next = [];
    responses.forEach(function (resp, i) {
      var job = jobs[i], roster = out[job.id], body = {};
      try { body = JSON.parse(resp.getContentText() || '{}'); } catch (err) { /* handled below */ }
      if (resp.getResponseCode() !== 200) {
        // Never save a half-loaded roster: that would look like students vanished.
        if (job.kind !== 'owner') roster.error = (body.error && body.error.message) || ('Google Classroom error ' + resp.getResponseCode());
        return;
      }
      if (job.kind === 'owner') { roster.ownerId = body.ownerId || ''; return; }
      roster[job.kind] = roster[job.kind].concat(body[job.kind] || []);
      if (body.nextPageToken) next.push({ id: job.id, kind: job.kind, path: listPath(job.id, job.kind, body.nextPageToken) });
    });
    jobs = next;
  }

  var now = new Date().toISOString();
  courseIds.forEach(function (id) {
    var r = out[id];
    if (r.error) { out[id] = { error: r.error }; return; }
    out[id] = {
      cachedAt: now,
      teachers: r.teachers.map(function (t) { return Object.assign({}, t, { isPrimary: t.userId === r.ownerId }); }),
      students: r.students,
    };
  });
  return out;
}

/** Run nightly from a trigger: loads every active classroom's roster in advance. */
function warmRosters() {
  var started = Date.now(), props = PropertiesService.getScriptProperties();
  var ids = getCourses(true).courses
    .filter(function (c) { return String(c.courseState).toUpperCase() === 'ACTIVE'; })
    .map(function (c) { return String(c.id); }).sort();
  // If time ran out last night, start with the classrooms that were missed.
  var after = props.getProperty('WARM_AFTER') || '';
  ids = ids.filter(function (id) { return id > after; }).concat(ids.filter(function (id) { return id <= after; }));

  var done = 0, failed = 0;
  for (var i = 0; i < ids.length; i += 10) {
    if (Date.now() - started > 270000) break;   // stay clear of the 6 minute limit
    var batch = ids.slice(i, i + 10), rosters = fetchRosters_(batch);
    batch.forEach(function (id) {
      if (rosters[id].error) { failed++; return; }
      writeCacheJson_(courseMembersCacheFile_(id), rosters[id]);
      done++;
    });
    props.setProperty('WARM_AFTER', batch[batch.length - 1]);
  }
  console.log('warmRosters: ' + done + ' of ' + ids.length + ' saved, ' + failed + ' failed, ' + Math.round((Date.now() - started) / 1000) + 's');
}

/** Run once by hand after installing. Reads only; changes nothing in Classroom. */
function testSpeed() {
  var course = getCourses(false).courses.filter(function (c) { return String(c.courseState).toUpperCase() === 'ACTIVE'; })[0];
  if (!course) { console.log('No active classrooms to test with.'); return; }
  var time = function (label, fn) { var t = Date.now(), r = fn(); console.log(label + ': ' + (Date.now() - t) + ' ms, ' + r.students.length + ' students, ' + r.teachers.length + ' teachers'); };
  time('Straight from Google', function () { return getCourseMembers(course.id, true); });
  time('Saved copy', function () { return getCourseMembers(course.id, false); });
}
