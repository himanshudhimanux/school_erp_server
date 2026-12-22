import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { setupDb, teardownDb, createUser, createSchool, createPlan, addMember, createApp, PASSWORD, Campus } from './helpers.js';

const { AcademicSession, SchoolClass, Section, Subject, ClassSubject, TeachingAssignment } = await import('../src/modules/academics/academics.models.js');
const { Student, Enrollment } = await import('../src/modules/students/student.model.js');
const { Guardian, StudentGuardian } = await import('../src/modules/parents/guardian.model.js');
const { Homework } = await import('../src/modules/homework/homework.model.js');
const { AuditLog } = await import('../src/modules/audit/auditLog.model.js');
const { todayIn, addDays, formatDateOnly } = await import('../src/utils/dates.js');
const { PLAN_MODULES } = await import('../src/constants/modules.js');

let app;
const S = {};
const T = {};
const M = {};
const ids = {};
const today = todayIn('UTC');
const ymd = (d) => formatDateOnly(d);
const bearer = (t) => ({ Authorization: `Bearer ${t}` });
const tokenFor = async (email) => (await request(app).post('/api/v1/auth/login').send({ email, password: PASSWORD })).body.data.accessToken;
const api = (method, path, token) => request(app)[method](`/api/v1${path}`).set(bearer(token));
const expectStatus = (r, status) => assert.equal(r.status, status, JSON.stringify(r.body));

before(async () => {
  await setupDb();
  app = createApp();
  S.a = await createSchool('hw-a', { timezone: 'UTC' });
  S.b = await createSchool('hw-b');
  S.c = await createSchool('hw-c', { plan: await createPlan('no-homework', { modules: PLAN_MODULES.filter((m) => m !== 'homework') }) });
  const schoolId = S.a._id;
  const campusId = (await Campus.findOne({ schoolId, isMain: true }))._id;
  const session = await AcademicSession.create({ schoolId, name: 'Current', startDate: addDays(today, -100), endDate: addDays(today, 200), status: 'active', isCurrent: true });
  const g1 = await SchoolClass.create({ schoolId, name: 'Grade 1', code: 'G1', order: 1 });
  const [math, eng, sci] = await Subject.create([
    { schoolId, name: 'Maths', code: 'MATH' },
    { schoolId, name: 'English', code: 'ENG' },
    { schoolId, name: 'Science', code: 'SCI' },
  ]);
  await ClassSubject.create([
    { schoolId, sessionId: session._id, classId: g1._id, subjectId: math._id },
    { schoolId, sessionId: session._id, classId: g1._id, subjectId: eng._id },
  ]);
  Object.assign(ids, { session: String(session._id), math: String(math._id), eng: String(eng._id), sci: String(sci._id) });

  const people = {
    admin: ['admin@hw-a.test', S.a, ['school_admin']],
    teacher: ['teacher@hw-a.test', S.a, ['teacher']],
    teacher2: ['teacher2@hw-a.test', S.a, ['teacher']],
    accountant: ['acct@hw-a.test', S.a, ['accountant']],
    parent: ['parent@hw-a.test', S.a, ['parent']],
    student: ['student@hw-a.test', S.a, ['student']],
    ownerB: ['owner@hw-b.test', S.b, ['school_owner']],
    ownerC: ['owner@hw-c.test', S.c, ['school_owner']],
  };
  for (const [key, [email, school, roles]] of Object.entries(people)) {
    const u = await createUser(email);
    M[key] = String((await addMember(school, u, roles))._id);
    T[key] = await tokenFor(email);
  }
  const [a, b] = await Section.create([
    { schoolId, sessionId: session._id, classId: g1._id, campusId, name: 'A', classTeacherId: M.teacher2 },
    { schoolId, sessionId: session._id, classId: g1._id, campusId, name: 'B' },
  ]);
  Object.assign(ids, { secA: String(a._id), secB: String(b._id) });
  await TeachingAssignment.create([
    { schoolId, sessionId: session._id, sectionId: a._id, subjectId: math._id, teacherId: M.teacher },
    { schoolId, sessionId: session._id, sectionId: b._id, subjectId: math._id, teacherId: M.teacher2 },
  ]);
  const mk = async (firstName, sec, extra = {}) => {
    const s = await Student.create({ schoolId, admissionNo: `H-${firstName.toUpperCase()}`, firstName, lastName: 'Rao', gender: 'female', campusId, admissionDate: today, ...extra });
    await Enrollment.create({ schoolId, studentId: s._id, sessionId: session._id, classId: g1._id, sectionId: sec, campusId });
    return String(s._id);
  };
  ids.s1 = await mk('Asha', a._id);
  ids.s2 = await mk('Bela', a._id, { membershipId: M.student });
  ids.s3 = await mk('Chitra', b._id);
  const guardian = await Guardian.create({ schoolId, name: 'Parent Asha', phone: '+919811111111', phoneNormalized: '+919811111111', membershipId: M.parent });
  await StudentGuardian.create({ schoolId, studentId: ids.s1, guardianId: guardian._id, relation: 'mother', isPrimary: true });
  await StudentGuardian.create({ schoolId, studentId: ids.s3, guardianId: guardian._id, relation: 'mother' });
});
after(teardownDb);

const body = (extra = {}) => ({ sectionId: ids.secA, subjectId: ids.math, title: 'Exercise 4.2', instructions: 'Questions 1 to 10', dueDate: ymd(addDays(today, 2)), ...extra });

describe('setting homework', () => {
  test('a subject teacher sets homework for their section and subject', async () => {
    const r = await api('post', '/homework', T.teacher).send(body());
    expectStatus(r, 201);
    assert.equal(r.body.data.subject.name, 'Maths');
    assert.equal(r.body.data.section.displayName, 'Grade 1 - A');
    assert.equal(r.body.data.teacher.name, 'teacher');
    assert.equal(r.body.data.displayStatus, 'upcoming');
    assert.equal(r.body.data.assignedOn.slice(0, 10), ymd(today), 'assigned today by default');
    ids.hw1 = r.body.data._id;
    assert.ok(await AuditLog.exists({ schoolId: S.a._id, action: 'homework.created', entityId: ids.hw1 }));
  });

  test('teachers are limited to what they teach; class teachers may set any subject in their section', async () => {
    assert.equal((await api('post', '/homework', T.teacher).send(body({ sectionId: ids.secB }))).body.error.code, 'SECTION_ACCESS_DENIED');
    assert.equal((await api('post', '/homework', T.teacher).send(body({ subjectId: ids.eng }))).body.error.code, 'NOT_SUBJECT_TEACHER');
    expectStatus(await api('post', '/homework', T.teacher2).send(body({ subjectId: ids.eng, title: 'Read chapter 3', dueDate: ymd(today) })), 201);
    // An admin may set homework for any section.
    expectStatus(await api('post', '/homework', T.admin).send(body({ sectionId: ids.secB, title: 'Times tables', dueDate: ymd(addDays(today, -3)), assignedOn: ymd(addDays(today, -5)) })), 201);
  });

  test('validation: subject on the curriculum, due date not before assigned date', async () => {
    assert.equal((await api('post', '/homework', T.admin).send(body({ subjectId: ids.sci }))).body.error.code, 'SUBJECT_NOT_IN_CLASS');
    const bad = await api('post', '/homework', T.teacher).send(body({ assignedOn: ymd(addDays(today, 3)), dueDate: ymd(addDays(today, 1)) }));
    expectStatus(bad, 422);
    assert.equal(bad.body.error.details[0].field, 'body.dueDate');
    expectStatus(await api('post', '/homework', T.teacher).send(body({ title: 'x' })), 422);
  });

  test('permissions and plan', async () => {
    expectStatus(await api('post', '/homework', T.accountant).send(body()), 403);
    expectStatus(await api('get', '/homework', T.parent), 403);
    expectStatus(await api('get', `/homework/${ids.hw1}`, T.ownerB), 404);
    assert.equal((await api('get', '/homework', T.ownerC)).body.error.code, 'MODULE_NOT_ENABLED');
  });
});

describe('managing homework', () => {
  test('lists are scoped: teachers see their sections, admins see all', async () => {
    const mine = await api('get', '/homework', T.teacher);
    assert.deepEqual(mine.body.data.map((h) => h.title).sort(), ['Exercise 4.2', 'Read chapter 3']);
    assert.equal((await api('get', '/homework?mine=true', T.teacher)).body.data.length, 1);
    assert.equal((await api('get', '/homework', T.admin)).body.meta.total, 3);
    assert.equal((await api('get', `/homework?sectionId=${ids.secB}`, T.teacher)).body.error.code, 'SECTION_ACCESS_DENIED');
    assert.equal((await api('get', '/homework?search=times', T.admin)).body.data.length, 1);
    const due = (r) => r.body.data.map((h) => h.dueDate);
    const desc = due(await api('get', '/homework', T.admin));
    assert.deepEqual(desc, [...desc].sort().reverse());
    assert.deepEqual(due(await api('get', '/homework?order=asc', T.admin)), [...desc].sort());
  });

  test('only the author (or an admin) edits, cancels or deletes', async () => {
    const other = await api('get', '/homework?mine=true', T.teacher2);
    const id2 = other.body.data[0]._id;
    assert.equal((await api('patch', `/homework/${id2}`, T.teacher).send({ title: 'Changed' })).body.error.code, 'NOT_AUTHOR');
    assert.equal((await api('get', `/homework/${id2}`, T.teacher)).body.data.canEdit, false);
    const up = await api('patch', `/homework/${ids.hw1}`, T.teacher).send({ dueDate: ymd(addDays(today, 4)) });
    expectStatus(up, 200);
    assert.equal(up.body.data.dueDate.slice(0, 10), ymd(addDays(today, 4)));
    expectStatus(await api('patch', `/homework/${ids.hw1}`, T.teacher).send({ dueDate: ymd(addDays(today, -200)) }), 422);

    const c = await api('post', `/homework/${id2}/cancel`, T.admin).send({ reason: 'Teacher absent' });
    expectStatus(c, 200);
    assert.equal(c.body.data.displayStatus, 'cancelled');
    assert.equal((await api('post', `/homework/${id2}/cancel`, T.admin).send({})).body.error.code, 'ALREADY_CANCELLED');
    assert.equal((await api('patch', `/homework/${id2}`, T.admin).send({ title: 'Again' })).body.error.code, 'HOMEWORK_CANCELLED');
  });

  test('sections, subjects and sessions with homework cannot be deleted', async () => {
    const r = await api('delete', `/academics/sections/${ids.secA}`, T.admin);
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.match(r.body.error.message, /homework/);
  });
});

describe('family view', () => {
  test('a student sees their section’s homework, upcoming first; cancelled items are hidden', async () => {
    const r = await api('get', '/portal/homework', T.student);
    expectStatus(r, 200);
    assert.deepEqual(r.body.data.map((h) => h.title), ['Exercise 4.2']);
    assert.equal(r.body.data[0].displayStatus, 'upcoming');
    expectStatus(await api('get', `/portal/homework/${ids.hw1}`, T.student), 200);
  });

  test('a parent chooses a child; other children’s or sections’ homework is not reachable', async () => {
    assert.equal((await api('get', '/portal/homework', T.parent)).body.error.code, 'STUDENT_REQUIRED');
    const a = await api('get', `/portal/homework?studentId=${ids.s1}`, T.parent);
    assert.deepEqual(a.body.data.map((h) => h.title), ['Exercise 4.2']);
    const past = await api('get', `/portal/homework?studentId=${ids.s3}&when=past`, T.parent);
    assert.deepEqual(past.body.data.map((h) => [h.title, h.displayStatus]), [['Times tables', 'past_due']]);
    expectStatus(await api('get', `/portal/homework/${ids.hw1}?studentId=${ids.s3}`, T.parent), 404);
    expectStatus(await api('get', `/portal/homework?studentId=${ids.s2}`, T.parent), 404);
  });

  test('deleting removes it for everyone', async () => {
    expectStatus(await api('delete', `/homework/${ids.hw1}`, T.teacher2), 403);
    expectStatus(await api('delete', `/homework/${ids.hw1}`, T.teacher), 200);
    assert.equal(await Homework.countDocuments({ schoolId: S.a._id, _id: ids.hw1 }), 0);
    assert.equal((await api('get', '/portal/homework', T.student)).body.data.length, 0);
  });
});

describe('family portal: school contact', () => {
  test('families get only the school’s contact details, never its settings', async () => {
    const { School } = await import('../src/modules/schools/school.model.js');
    await School.updateOne({ _id: S.a._id }, { $set: { phone: '0112345678', email: 'office@hw-a.test', 'address.city': 'Delhi' } });
    const r = await api('get', '/portal/school', T.parent);
    expectStatus(r, 200);
    assert.deepEqual(Object.keys(r.body.data).sort(), ['address', 'email', 'logoUrl', 'name', 'phone']);
    assert.equal(r.body.data.phone, '0112345678');
    assert.equal(r.body.data.address.city, 'Delhi');
    expectStatus(await api('get', '/portal/school', T.student), 200);
  });
});
