import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { setupDb, teardownDb, createUser, createSchool, addMember, createApp, PASSWORD, Campus } from './helpers.js';

const { AcademicSession, SchoolClass, Section } = await import('../src/modules/academics/academics.models.js');
const { Student, Enrollment } = await import('../src/modules/students/student.model.js');
const { Guardian, StudentGuardian } = await import('../src/modules/parents/guardian.model.js');
const { Book, BookIssue } = await import('../src/modules/library/library.models.js');
const { FeeInvoice } = await import('../src/modules/fees/fee.models.js');
const { Role } = await import('../src/modules/roles/role.model.js');
const { AuditLog } = await import('../src/modules/audit/auditLog.model.js');
const { dateInWords } = await import('../src/modules/certificates/certificate.service.js');
const { todayIn, addDays, formatDateOnly, parseDateOnly } = await import('../src/utils/dates.js');

await setupDb();

let app;
const S = {};
const T = {};
const ids = {};
const today = todayIn('UTC');
const ymd = (d) => formatDateOnly(d);
const tokenFor = async (email) => (await request(app).post('/api/v1/auth/login').send({ email, password: PASSWORD })).body.data.accessToken;
const api = (method, path, token) => request(app)[method](`/api/v1${path}`).set({ Authorization: `Bearer ${token}` });
const expectStatus = (r, status) => assert.equal(r.status, status, JSON.stringify(r.body));

before(async () => {
  app = createApp();
  S.a = await createSchool('cert-a', { timezone: 'UTC', address: { line1: '12 Mall Road', city: 'Shimla', state: 'HP' } });
  S.b = await createSchool('cert-b');
  const schoolId = S.a._id;
  const campusId = (await Campus.findOne({ schoolId }))._id;
  const session = await AcademicSession.create({ schoolId, name: '2026-27', startDate: addDays(today, -200), endDate: addDays(today, 200), status: 'active', isCurrent: true });
  const cls = await SchoolClass.create({ schoolId, name: 'Class 5', code: 'C5', order: 7 });
  const sec = await Section.create({ schoolId, sessionId: session._id, classId: cls._id, campusId, name: 'A' });

  const issuer = await Role.create({ schoolId, name: 'Certificate clerk', key: 'cert_clerk', permissions: ['certificates.read', 'certificates.issue', 'students.read'] });
  for (const [key, roles, extra] of [
    ['admin', ['school_admin']],
    ['accountant', ['accountant']],
    ['teacher', ['teacher']],
    ['parent', ['parent']],
    ['clerk', [], { customRoleIds: [issuer._id] }],
  ]) {
    const u = await createUser(`${key}@cert-a.test`, { name: key });
    await addMember(S.a, u, roles, extra);
    T[key] = await tokenFor(`${key}@cert-a.test`);
  }
  await addMember(S.b, await createUser('owner@cert-b.test'), ['school_owner']);
  T.ownerB = await tokenFor('owner@cert-b.test');

  const admitted = addDays(today, -150);
  const mk = async (firstName, extra = {}) => {
    const s = await Student.create({ schoolId, admissionNo: `CT-${firstName}`, firstName, lastName: 'Kumar', gender: 'male', campusId, admissionDate: admitted, dateOfBirth: parseDateOnly('2015-08-15'), nationality: 'Indian', ...extra });
    await Enrollment.create({ schoolId, studentId: s._id, sessionId: session._id, classId: cls._id, sectionId: sec._id, campusId, rollNo: Object.keys(ids).length + 1, enrolledOn: admitted });
    return s._id;
  };
  ids.ravi = await mk('Ravi');
  ids.sita = await mk('Sita', { gender: 'female' });
  const father = await Guardian.create({ schoolId, name: 'Mohan Kumar', phone: '+919811111111', phoneNormalized: '+919811111111' });
  const mother = await Guardian.create({ schoolId, name: 'Geeta Kumar', phone: '+919822222222', phoneNormalized: '+919822222222' });
  await StudentGuardian.create({ schoolId, studentId: ids.ravi, guardianId: father._id, relation: 'father', isPrimary: true });
  await StudentGuardian.create({ schoolId, studentId: ids.ravi, guardianId: mother._id, relation: 'mother' });

  // Ravi owes a fee that is due, has a later instalment and a library book out.
  const invoice = (invoiceNo, dueDate, amount) => FeeInvoice.create({ schoolId, invoiceNo, studentId: ids.ravi, sessionId: session._id, classId: cls._id, sectionId: sec._id, campusId, title: invoiceNo, dueDate, lines: [{ categoryId: cls._id, name: 'Tuition', amount }], subtotal: amount, total: amount });
  ids.dueInvoice = (await invoice('INV-1', addDays(today, -5), 500000))._id;
  ids.laterInvoice = (await invoice('INV-2', addDays(today, 30), 300000))._id;
  const book = await Book.create({ schoolId, title: 'Wings of Fire', totalCopies: 1, availableCopies: 0 });
  ids.loan = (await BookIssue.create({ schoolId, bookId: book._id, borrowerType: 'student', studentId: ids.ravi, issuedAt: addDays(today, -3), dueDate: addDays(today, 4) }))._id;
});
after(teardownDb);

describe('certificates', () => {
  test('date of birth in words', () => {
    assert.equal(dateInWords(parseDateOnly('2015-08-15')), 'Fifteenth August Two Thousand Fifteen');
    assert.equal(dateInWords(parseDateOnly('2010-01-01')), 'First January Two Thousand Ten');
    assert.equal(dateInWords(null), null);
  });

  test('the draft shows printed details and what is still owed', async () => {
    const r = await api('get', `/certificates/students/${ids.ravi}/draft`, T.admin);
    expectStatus(r, 200);
    const d = r.body.data;
    assert.equal(d.student.name, 'Ravi Kumar');
    assert.equal(d.fatherName, 'Mohan Kumar');
    assert.equal(d.motherName, 'Geeta Kumar');
    assert.deepEqual(d.lastClass, { className: 'Class 5', section: 'A', session: '2026-27', rollNo: 1 });
    assert.equal(d.admittedClass, 'Class 5');
    assert.equal(d.dues.fees.dueAmount, 500000);
    assert.equal(d.dues.fees.upcomingAmount, 300000);
    assert.deepEqual(d.dues.noDuesBlockers.map((b) => b.key), ['fees_due', 'library_books']);
    assert.deepEqual(d.dues.leavingBlockers.map((b) => b.key), ['fees_due', 'library_books', 'fees_upcoming']);
    assert.equal(d.dues.clearForNoDues, false);
  });

  test('permissions: only office staff issue certificates; families cannot reach them', async () => {
    expectStatus(await api('get', '/certificates', T.teacher), 403);
    expectStatus(await api('get', '/certificates', T.parent), 403);
    expectStatus(await api('get', '/certificates', T.accountant), 200);
    const denied = await api('post', '/certificates', T.accountant).send({ type: 'character', studentId: ids.sita, conduct: 'Good' });
    expectStatus(denied, 403);
    assert.equal(denied.body.error.code, 'PERMISSION_DENIED');
    expectStatus(await api('post', '/certificates', T.accountant).send({ type: 'transfer', studentId: ids.sita, leavingDate: ymd(today), reason: 'Moving away', conduct: 'Good' }), 403);
    expectStatus(await api('post', '/certificates', T.teacher).send({ type: 'no_dues', studentId: ids.sita }), 403);
    expectStatus(await api('get', `/certificates/students/${ids.ravi}/draft`, T.ownerB), 404);
  });

  test('No Dues is refused while anything is owed, and issued once it is clear', async () => {
    const refused = await api('post', '/certificates', T.admin).send({ type: 'no_dues', studentId: ids.ravi });
    expectStatus(refused, 409);
    assert.equal(refused.body.error.code, 'DUES_PENDING');
    assert.match(refused.body.error.message, /not returned/);

    await FeeInvoice.updateOne({ schoolId: S.a._id, _id: ids.dueInvoice }, { paidAmount: 500000, status: 'paid' });
    await BookIssue.updateOne({ schoolId: S.a._id, _id: ids.loan }, { status: 'returned', returnedAt: today, fine: 4000, fineStatus: 'pending' });
    const fine = await api('post', '/certificates', T.admin).send({ type: 'no_dues', studentId: ids.ravi });
    assert.equal(fine.body.error.code, 'DUES_PENDING', 'an unpaid library fine still blocks');
    await BookIssue.updateOne({ schoolId: S.a._id, _id: ids.loan }, { fineStatus: 'waived' });

    const r = await api('post', '/certificates', T.accountant).send({ type: 'no_dues', studentId: ids.ravi, purpose: 'Board exam registration' });
    expectStatus(r, 201);
    const c = r.body.data;
    assert.equal(c.certificateNo, 'ND-0001');
    assert.equal(c.data.school.name, 'cert-a school');
    assert.equal(c.data.school.address, '12 Mall Road, Shimla, HP');
    assert.equal(c.data.upcomingFees, 300000, 'instalments not yet due are noted, not blocking');
    assert.equal(c.data.clearance[0].department, 'Fees');
    assert.match(c.data.clearance[0].note, /not yet due/);
  });

  test('character certificate needs a conduct grade', async () => {
    expectStatus(await api('post', '/certificates', T.admin).send({ type: 'character', studentId: ids.sita }), 422);
    expectStatus(await api('post', '/certificates', T.admin).send({ type: 'character', studentId: ids.sita, conduct: 'Brilliant' }), 422);
    const r = await api('post', '/certificates', T.admin).send({ type: 'character', studentId: ids.sita, conduct: 'Very good', purpose: 'Scholarship' });
    expectStatus(r, 201);
    assert.equal(r.body.data.certificateNo, 'CC-0001');
    assert.equal(r.body.data.data.conduct, 'Very good');
    assert.equal(r.body.data.data.student.status, 'active');
  });

  test('a TC needs permission to update students', async () => {
    const r = await api('post', '/certificates', T.clerk).send({ type: 'transfer', studentId: ids.sita, leavingDate: ymd(today), reason: 'Parents relocating', conduct: 'Good' });
    expectStatus(r, 403);
    expectStatus(await api('post', '/certificates', T.clerk).send({ type: 'character', studentId: ids.sita, conduct: 'Good' }), 201);
  });

  test('TC: dates are checked, open dues need a reason, and the student is marked as left', async () => {
    const base = { type: 'transfer', studentId: ids.ravi, reason: 'Parents relocating to Delhi', conduct: 'Good', promotion: 'qualified' };
    expectStatus(await api('post', '/certificates', T.admin).send({ ...base, leavingDate: ymd(addDays(today, 1)) }), 422);
    expectStatus(await api('post', '/certificates', T.admin).send({ ...base, leavingDate: ymd(addDays(today, -400)) }), 422);

    const blocked = await api('post', '/certificates', T.admin).send({ ...base, leavingDate: ymd(today) });
    expectStatus(blocked, 409);
    assert.deepEqual(blocked.body.error.details.blockers.map((b) => b.key), ['fees_upcoming']);

    const r = await api('post', '/certificates', T.admin).send({ ...base, leavingDate: ymd(today), duesOverrideReason: 'State rules do not allow withholding a TC' });
    expectStatus(r, 201);
    const c = r.body.data;
    assert.equal(c.certificateNo, 'TC-0001');
    assert.equal(c.duesOverride.reason, 'State rules do not allow withholding a TC');
    assert.equal(c.data.feesStatus, 'Dues pending');
    assert.equal(c.data.feesOwed, 300000);
    assert.equal(c.data.lastClass.className, 'Class 5', 'the class is captured before the enrollment ends');
    assert.equal(c.data.student.dateOfBirthInWords, 'Fifteenth August Two Thousand Fifteen');

    const student = await Student.findOne({ schoolId: S.a._id, _id: ids.ravi }).lean();
    assert.equal(student.status, 'transferred');
    assert.equal(ymd(student.leftOn), ymd(today));
    assert.equal(student.leavingReason, 'Parents relocating to Delhi');
    assert.equal((await Enrollment.findOne({ schoolId: S.a._id, studentId: ids.ravi }).lean()).status, 'left');
    assert.ok(await AuditLog.exists({ schoolId: S.a._id, action: 'certificate.issued', entityId: c._id }));

    const again = await api('post', '/certificates', T.admin).send({ ...base, leavingDate: ymd(today), duesOverrideReason: 'Duplicate request' });
    assert.equal(again.body.error.code, 'TC_ALREADY_ISSUED');
    ids.tc = c._id;
  });

  test('cancelling a certificate; a new TC can then be issued', async () => {
    expectStatus(await api('post', `/certificates/${ids.tc}/cancel`, T.accountant).send({ reason: 'Wrong date' }), 403);
    const r = await api('post', `/certificates/${ids.tc}/cancel`, T.admin).send({ reason: 'Wrong date of leaving' });
    expectStatus(r, 200);
    assert.equal(r.body.data.status, 'cancelled');
    assert.equal(r.body.data.cancelReason, 'Wrong date of leaving');
    assert.equal((await api('post', `/certificates/${ids.tc}/cancel`, T.admin).send({ reason: 'Again' })).body.error.code, 'ALREADY_CANCELLED');
    assert.equal((await Student.findOne({ schoolId: S.a._id, _id: ids.ravi }).lean()).status, 'transferred', 'cancelling does not re-admit the student');

    await FeeInvoice.updateOne({ schoolId: S.a._id, _id: ids.laterInvoice }, { status: 'cancelled' });
    const fresh = await api('post', '/certificates', T.admin).send({ type: 'transfer', studentId: ids.ravi, leavingDate: ymd(addDays(today, -1)), reason: 'Parents relocating to Delhi', conduct: 'Good' });
    expectStatus(fresh, 201);
    assert.equal(fresh.body.data.certificateNo, 'TC-0002');
    assert.equal(fresh.body.data.duesOverride, null);
    assert.equal(fresh.body.data.data.feesStatus, 'All dues cleared');
  });

  test('list, search, school isolation and delete protection', async () => {
    const all = await api('get', '/certificates', T.admin);
    assert.equal(all.body.meta.total, 5);
    assert.equal((await api('get', '/certificates?type=transfer&status=issued', T.admin)).body.meta.total, 1);
    assert.equal((await api('get', '/certificates?search=sita', T.admin)).body.meta.total, 2);
    assert.equal((await api('get', '/certificates?search=ND-0001', T.admin)).body.meta.total, 1);
    expectStatus(await api('get', `/certificates/${ids.tc}`, T.ownerB), 404);
    expectStatus(await api('get', `/certificates/${ids.tc}`, T.admin), 200);
    const del = await api('delete', `/students/${ids.sita}`, T.admin);
    expectStatus(del, 409);
    assert.match(del.body.error.message, /certificate/);
  });

  test('settings: affiliation number and school code print on new certificates', async () => {
    expectStatus(await api('patch', '/certificates/settings', T.accountant).send({ affiliationNo: '123' }), 403);
    const s = await api('patch', '/certificates/settings', T.admin).send({ affiliationNo: '2130456', schoolCode: '02110100101' });
    expectStatus(s, 200);
    assert.deepEqual(s.body.data, { affiliationNo: '2130456', schoolCode: '02110100101' });
    const c = await api('post', '/certificates', T.admin).send({ type: 'character', studentId: ids.ravi, conduct: 'Good' });
    expectStatus(c, 201);
    assert.equal(c.body.data.data.school.affiliationNo, '2130456');
    assert.equal(c.body.data.data.student.status, 'transferred');
    expectStatus(await api('patch', '/certificates/settings', T.admin).send({ affiliationNo: '' }), 200);
    assert.equal((await api('get', '/certificates/settings', T.admin)).body.data.affiliationNo, null);
  });
});
