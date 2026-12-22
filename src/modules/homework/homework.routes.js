import { Router } from 'express';
import { z } from 'zod';
import { requirePermission } from '../../middleware/authorize.js';
import { validate } from '../../middleware/validate.js';
import { ok, created } from '../../utils/response.js';
import { paginationQuery } from '../../utils/pagination.js';
import { dateOnly } from '../../utils/dates.js';
import { objectId } from '../auth/auth.validators.js';
import { auditContext } from '../audit/audit.service.js';
import { hasStaffRole } from '../students/access.js';
import { ApiError } from '../../utils/ApiError.js';
import { registerDeleteGuard, countGuard } from '../../utils/dependencyGuards.js';
import { Homework, HOMEWORK_STATUSES } from './homework.model.js';
import * as svc from './homework.service.js';

const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
registerDeleteGuard('section', countGuard((schoolId, id) => Homework.countDocuments({ schoolId, sectionId: id }), (n) => `it has ${plural(n, 'homework item')}`));
registerDeleteGuard('subject', countGuard((schoolId, id) => Homework.countDocuments({ schoolId, subjectId: id }), (n) => `${plural(n, 'homework item')} use it`));
registerDeleteGuard('session', countGuard((schoolId, id) => Homework.countDocuments({ schoolId, sessionId: id }), (n) => `it has ${plural(n, 'homework item')}`));

const router = Router();
// Staff routes; parents and students read homework through /portal/homework.
router.use((req, _res, next) => (hasStaffRole(req.tenant) ? next() : next(ApiError.forbidden('Use the portal to view homework', { code: 'STAFF_ONLY' }))));

const id = z.object({ id: objectId });
const fields = {
  title: z.string().trim().min(3).max(150),
  instructions: z.string().trim().max(5000).optional(),
  assignedOn: dateOnly.optional(),
  dueDate: dateOnly,
};

router.get(
  '/',
  requirePermission('homework.read'),
  validate({
    query: paginationQuery.extend({
      sectionId: objectId.optional(),
      subjectId: objectId.optional(),
      status: z.enum(HOMEWORK_STATUSES).optional(),
      mine: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
      from: dateOnly.optional(),
      to: dateOnly.optional(),
      search: z.string().trim().max(100).optional(),
      order: z.enum(['asc', 'desc']).optional(),
    }),
  }),
  async (req, res) => {
    const { items, meta } = await svc.listHomework(req.tenant, req.validatedQuery);
    return ok(res, items, { meta });
  },
);
router.post('/', requirePermission('homework.create'), validate({ body: z.object({ sectionId: objectId, subjectId: objectId, ...fields }).strict() }), async (req, res) =>
  created(res, await svc.createHomework(req.tenant, req.body, auditContext(req)), 'Homework set'),
);
router.get('/:id', requirePermission('homework.read'), validate({ params: id }), async (req, res) => ok(res, await svc.getHomework(req.tenant, req.params.id)));
router.patch(
  '/:id',
  requirePermission('homework.update'),
  validate({ params: id, body: z.object(fields).partial().strict().refine((d) => Object.keys(d).length > 0, 'Provide at least one field to update') }),
  async (req, res) => ok(res, await svc.updateHomework(req.tenant, req.params.id, req.body, auditContext(req)), { message: 'Homework updated' }),
);
router.post('/:id/cancel', requirePermission('homework.update'), validate({ params: id, body: z.object({ reason: z.string().trim().max(300).optional() }).strict() }), async (req, res) =>
  ok(res, await svc.cancelHomework(req.tenant, req.params.id, req.body, auditContext(req)), { message: 'Homework cancelled' }),
);
router.delete('/:id', requirePermission('homework.delete'), validate({ params: id }), async (req, res) => {
  await svc.deleteHomework(req.tenant, req.params.id, auditContext(req));
  return ok(res, null, { message: 'Homework deleted' });
});

export default router;
