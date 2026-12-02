import { Router } from 'express';
import { z } from 'zod';
import { requirePermission, requireAnyPermission } from '../../middleware/authorize.js';
import { validate } from '../../middleware/validate.js';
import { ok, created } from '../../utils/response.js';
import { paginationQuery } from '../../utils/pagination.js';
import { dateOnly } from '../../utils/dates.js';
import { objectId } from '../auth/auth.validators.js';
import { auditContext } from '../audit/audit.service.js';
import { hasStaffRole } from '../students/access.js';
import { ApiError } from '../../utils/ApiError.js';
import { registerDeleteGuard, countGuard } from '../../utils/dependencyGuards.js';
import { Certificate, CERTIFICATE_TYPES, CONDUCT_GRADES } from './certificate.model.js';
import * as svc from './certificate.service.js';

registerDeleteGuard('student', countGuard((schoolId, id) => Certificate.countDocuments({ schoolId, studentId: id }), (n) => `${n} certificate(s) have been issued to them`));

const router = Router();
// Certificates are issued by the office; families do not use these routes.
router.use((req, _res, next) => (hasStaffRole(req.tenant) ? next() : next(ApiError.forbidden('Certificates are issued by the school office', { code: 'STAFF_ONLY' }))));

const id = z.object({ id: objectId });
const text = (max) => z.string().trim().max(max);
const conduct = z.enum(CONDUCT_GRADES);

const issueSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('transfer'),
      studentId: objectId,
      leavingDate: dateOnly,
      leavingStatus: z.enum(svc.LEAVING_STATUSES).default('transferred'),
      reason: z.string().trim().min(3).max(300),
      conduct,
      promotion: z.enum(['qualified', 'not_qualified', 'not_applicable']).default('not_applicable'),
      lastExamResult: text(120).optional(),
      applicationDate: dateOnly.optional(),
      remarks: text(500).optional(),
      duesOverrideReason: text(300).optional(),
    })
    .strict(),
  z.object({ type: z.literal('character'), studentId: objectId, conduct, purpose: text(150).optional(), remarks: text(500).optional() }).strict(),
  z.object({ type: z.literal('no_dues'), studentId: objectId, purpose: text(150).optional(), remarks: text(500).optional() }).strict(),
]);

router.get('/settings', requirePermission('certificates.read'), async (req, res) => ok(res, await svc.certificateSettings(req.tenant.schoolId)));
router.patch(
  '/settings',
  requirePermission('school.update'),
  validate({ body: z.object({ affiliationNo: text(40).nullable(), schoolCode: text(40).nullable() }).partial().strict().refine((d) => Object.keys(d).length > 0, 'Provide at least one setting') }),
  async (req, res) => ok(res, await svc.updateCertificateSettings(req.tenant, req.body, auditContext(req)), { message: 'Certificate settings saved' }),
);

router.get(
  '/',
  requirePermission('certificates.read'),
  validate({ query: paginationQuery.extend({ type: z.enum(CERTIFICATE_TYPES).optional(), status: z.enum(['issued', 'cancelled']).optional(), studentId: objectId.optional(), search: text(100).optional() }) }),
  async (req, res) => {
    const { items, meta } = await svc.listCertificates(req.tenant, req.validatedQuery);
    return ok(res, items, { meta });
  },
);
router.get('/students/:id/draft', requirePermission('certificates.read'), validate({ params: id }), async (req, res) => ok(res, await svc.certificateDraft(req.tenant, req.params.id)));
// certificates.no_dues may issue No Dues only; the service checks the type.
router.post('/', requireAnyPermission('certificates.issue', 'certificates.no_dues'), validate({ body: issueSchema }), async (req, res) => created(res, await svc.issueCertificate(req.tenant, req.body, auditContext(req)), 'Certificate issued'));
router.get('/:id', requirePermission('certificates.read'), validate({ params: id }), async (req, res) => ok(res, await svc.getCertificate(req.tenant, req.params.id)));
router.post('/:id/cancel', requirePermission('certificates.cancel'), validate({ params: id, body: z.object({ reason: z.string().trim().min(3).max(300) }).strict() }), async (req, res) =>
  ok(res, await svc.cancelCertificate(req.tenant, req.params.id, req.body, auditContext(req)), { message: 'Certificate cancelled' }),
);

export default router;
