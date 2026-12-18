const drivers = require('../services/driver.service');
const payroll = require('../services/driverPayroll.service');

const read = (req) => ({ tenantId: req.auth.tenantId, auth: req.auth, query: req.query });
const one = (req) => ({ tenantId: req.auth.tenantId, auth: req.auth, id: req.params.id });
const write = (req) => ({ tenantId: req.auth.tenantId, auth: req.auth, actingUserId: req.auth.userId, id: req.params.id, payload: req.body ?? {} });
const remove = (req) => ({ tenantId: req.auth.tenantId, auth: req.auth, actingUserId: req.auth.userId, id: req.params.id, confirmation: req.body?.confirmation });

// Each handler calls one service function and answers with its result.
function respond(fn, args, message, { status = 200, list = false } = {}) {
  return async (req, res) => {
    const result = await fn(args(req));
    res.status(status).json(list ? { ...result, message } : { data: result, message });
  };
}

module.exports = {
  listDrivers: respond(drivers.listDrivers, read, 'Drivers retrieved', { list: true }),
  getDriver: respond(drivers.getDriver, one, 'Driver retrieved'),
  createDriver: respond(drivers.createDriver, write, 'Driver added', { status: 201 }),
  updateDriver: respond(drivers.updateDriver, write, 'Driver updated'),
  markLeft: respond(drivers.markLeft, write, 'Driver marked as left'),
  markRejoined: respond(drivers.markRejoined, write, 'Driver marked as working'),
  deleteDriver: respond(drivers.deleteDriver, remove, 'Driver deleted'),

  listAssignments: respond(drivers.listAssignments, read, 'Assignments retrieved', { list: true }),
  createAssignment: respond(drivers.createAssignment, write, 'Driver assigned', { status: 201 }),
  endAssignment: respond(drivers.endAssignment, write, 'Assignment ended'),
  deleteAssignment: respond(drivers.deleteAssignment, remove, 'Assignment deleted'),

  getAttendanceDay: respond(payroll.getAttendanceDay, read, 'Attendance retrieved'),
  saveAttendanceDay: respond(payroll.saveAttendanceDay, write, 'Attendance saved'),
  getAttendanceRegister: respond(payroll.getAttendanceRegister, read, 'Attendance register retrieved'),
  saveAttendanceMonth: respond(payroll.saveAttendanceMonth, write, 'Attendance saved'),

  getSalarySheet: respond(payroll.getSalarySheet, read, 'Salary sheet retrieved'),
  listPayments: respond(payroll.listPayments, read, 'Salary payments retrieved', { list: true }),
  createPayment: respond(payroll.createPayment, write, 'Salary payment recorded', { status: 201 }),
  deletePayment: respond(payroll.deletePayment, remove, 'Salary payment deleted'),

  listAdvances: respond(payroll.listAdvances, read, 'Advances retrieved', { list: true }),
  createAdvance: respond(payroll.createAdvance, write, 'Advance recorded', { status: 201 }),
  updateAdvance: respond(payroll.updateAdvance, write, 'Advance updated'),
  deleteAdvance: respond(payroll.deleteAdvance, remove, 'Advance deleted'),
  getAdvanceRepayments: respond(payroll.getAdvanceRepayments, one, 'Repayments retrieved'),

  getReports: respond(payroll.getReports, read, 'Driver reports retrieved'),
};
