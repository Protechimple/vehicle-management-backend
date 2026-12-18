const express = require('express');
const driver = require('../controllers/driver.controller');
const { authenticated, requirePermission } = require('../middleware/authorize');
const { validateIdParam } = require('../middleware/idParam');

const can = (action) => requirePermission('DRIVER', action);

const assignments = express.Router();
assignments.param('id', validateIdParam('Assignment not found'));
assignments.get('/', can('READ'), driver.listAssignments);
assignments.post('/', can('ASSIGN'), driver.createAssignment);
assignments.post('/:id/end', can('ASSIGN'), driver.endAssignment);
assignments.delete('/:id', can('DELETE'), driver.deleteAssignment);

const attendance = express.Router();
attendance.get('/day', can('READ'), driver.getAttendanceDay);
attendance.put('/day', can('ATTENDANCE'), driver.saveAttendanceDay);
attendance.get('/register', can('READ'), driver.getAttendanceRegister);
attendance.put('/month', can('ATTENDANCE'), driver.saveAttendanceMonth);

// Salary rates, advances and payments: the service checks SALARY too.
const salary = express.Router();
salary.param('id', validateIdParam('Salary payment not found'));
salary.get('/sheet', can('SALARY'), driver.getSalarySheet);
salary.get('/payments', can('SALARY'), driver.listPayments);
salary.post('/payments', can('SALARY'), driver.createPayment);
salary.delete('/payments/:id', can('DELETE'), driver.deletePayment);

const advances = express.Router();
advances.param('id', validateIdParam('Advance not found'));
advances.get('/', can('SALARY'), driver.listAdvances);
advances.post('/', can('SALARY'), driver.createAdvance);
advances.get('/:id/repayments', can('SALARY'), driver.getAdvanceRepayments);
advances.put('/:id', can('SALARY'), driver.updateAdvance);
advances.delete('/:id', can('DELETE'), driver.deleteAdvance);

const router = express.Router();
router.use(authenticated);
router.use('/assignments', assignments);
router.use('/attendance', attendance);
router.use('/salary', salary);
router.use('/advances', advances);
router.get('/reports', can('READ'), driver.getReports);

router.param('id', validateIdParam('Driver not found'));
router.get('/', can('READ'), driver.listDrivers);
router.post('/', can('CREATE'), driver.createDriver);
router.get('/:id', can('READ'), driver.getDriver);
router.put('/:id', can('UPDATE'), driver.updateDriver);
router.post('/:id/left', can('UPDATE'), driver.markLeft);
router.post('/:id/rejoin', can('UPDATE'), driver.markRejoined);
router.delete('/:id', can('DELETE'), driver.deleteDriver);

module.exports = router;
