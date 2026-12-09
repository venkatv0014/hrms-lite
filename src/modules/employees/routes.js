import { hasPermission, viewLocals, withPermission } from '../../permissions.js';
import {
  EMPLOYMENT_TYPES,
  EmployeeError,
  archiveEmployee,
  createEmployee,
  getEmployee,
  listEmployees,
  markNotWorking,
  restoreEmployee,
  returnToWork,
  revealAadhaar,
  updateEmployee,
} from './service.js';

const NOTICES = {
  'employee-created': 'Employee added. The employee ID was generated automatically.',
  'employee-updated': 'Employee details saved.',
  'employee-archived': 'Employee archived. Attendance and payslip history is kept.',
  'employee-restored': 'Employee restored to the active list.',
  'employee-not-working': 'Marked as not working. They stay in payroll up to the last working day.',
  'employee-working': 'Marked as working again.',
};

function parseId(raw) {
  if (!/^\d+$/.test(String(raw))) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function can(request, permission) {
  return hasPermission(request.user.role, permission);
}

/** Values kept after a validation error. The Aadhaar field is deliberately never echoed back. */
function formValuesFromBody(body = {}) {
  return {
    name: String(body.name ?? ''),
    designation: String(body.designation ?? ''),
    basic_salary: String(body.basic_salary ?? ''),
    joined_on: String(body.joined_on ?? ''),
    mobile: String(body.mobile ?? ''),
    address: String(body.address ?? ''),
    employment_type: String(body.employment_type ?? ''),
    pf_enabled: ['1', 'on', 'true'].includes(String(body.pf_enabled ?? '').toLowerCase()) ? '1' : '',
    pf_number: String(body.pf_number ?? ''),
    pf_amount: String(body.pf_amount ?? ''),
  };
}

function formValuesFromEmployee(employee) {
  return {
    name: employee.name,
    designation: employee.designation,
    basic_salary: employee.basicSalaryInput ?? '',
    joined_on: employee.joinedOn ?? '',
    mobile: employee.mobile,
    address: employee.address,
    employment_type: employee.employmentType,
    pf_enabled: employee.pfEnabled ? '1' : '',
    pf_number: employee.pfNumber,
    pf_amount: employee.pfDeductionInput ?? '',
  };
}

export function registerEmployeeRoutes(app) {
  const { db } = app;
  const cipher = () => app.getAadhaarCipher();

  function renderList(request, reply, { error = '', status = 200, search = '', noticeKey = '', type = '', pf = '', work = '' } = {}) {
    const workFilter = work === 'working' || work === 'left' ? work : '';
    // Only known filter values are kept; they are echoed back into the form and the CSV-free list.
    const typeFilter = EMPLOYMENT_TYPES.some((item) => item.value === type) ? type : '';
    const pfFilter = pf === 'on' || pf === 'off' ? pf : '';
    const includeSalary = can(request, 'employee:view_salary');
    reply.code(status);
    return reply.view(
      'layout.ejs',
      viewLocals(request, {
        title: 'Employees',
        active: 'employees',
        view: 'employees/list.ejs',
        employees: listEmployees(db, { status: 'active', search, includeSalary, type: typeFilter, pf: pfFilter, work: workFilter }),
        workFilter,
        typeFilter,
        pfFilter,
        employmentTypes: EMPLOYMENT_TYPES,
        search: String(search ?? '').trim().slice(0, 60),
        includeSalary,
        canCreate: can(request, 'employee:create'),
        canEdit: can(request, 'employee:update'),
        canArchive: can(request, 'employee:archive'),
        canRestore: can(request, 'employee:restore'),
        notice: NOTICES[noticeKey] ?? '',
        error,
      }),
    );
  }

  function renderArchived(request, reply, { error = '', status = 200, noticeKey = '' } = {}) {
    reply.code(status);
    return reply.view(
      'layout.ejs',
      viewLocals(request, {
        title: 'Archived employees',
        active: 'employees',
        view: 'employees/archived.ejs',
        archived: listEmployees(db, {
          status: 'archived',
          includeSalary: can(request, 'employee:view_salary'),
        }),
        notice: NOTICES[noticeKey] ?? '',
        error,
      }),
    );
  }

  function renderForm(
    request,
    reply,
    { mode, employee = null, values, error = '', status = 200, revealedAadhaar = '' },
  ) {
    reply.code(status);
    return reply.view(
      'layout.ejs',
      viewLocals(request, {
        title: mode === 'create' ? 'Add employee' : 'Edit employee',
        active: 'employees',
        view: 'employees/form.ejs',
        mode,
        employee,
        values,
        error,
        revealedAadhaar,
        action: mode === 'create' ? '/employees' : `/employees/${employee.id}`,
        canSetPay: can(request, 'employee:view_salary'),
        employmentTypes: EMPLOYMENT_TYPES,
        canReveal: mode === 'edit' && can(request, 'employee:reveal_aadhaar'),
        canArchive: mode === 'edit' && can(request, 'employee:archive'),
      }),
    );
  }

  app.get(
    '/employees',
    withPermission('employee:list'),
    (request, reply) => {
      const noticeKey = String(request.query?.notice ?? '');
      const search = String(request.query?.q ?? '');
      return renderList(request, reply, {
        search,
        noticeKey,
        type: String(request.query?.type ?? ''),
        pf: String(request.query?.pf ?? ''),
        work: String(request.query?.work ?? ''),
      });
    },
  );

  app.get(
    '/employees/archived',
    withPermission('employee:restore'),
    (request, reply) => {
      return renderArchived(request, reply, { noticeKey: String(request.query?.notice ?? '') });
    },
  );

  app.get(
    '/employees/new',
    withPermission('employee:create'),
    (request, reply) => {
      return renderForm(request, reply, {
        mode: 'create',
        values: {
          name: '',
          designation: '',
          basic_salary: '',
          joined_on: '',
          mobile: '',
          address: '',
          employment_type: 'direct',
          pf_enabled: '',
          pf_number: '',
          pf_amount: '',
        },
      });
    },
  );

  app.post(
    '/employees',
    withPermission('employee:create'),
    (request, reply) => {
      try {
        createEmployee(db, request.user, request.body ?? {}, {
          cipher: cipher(),
          ip: request.ip,
        });
      } catch (error) {
        if (!(error instanceof EmployeeError)) throw error;
        return renderForm(request, reply, {
          mode: 'create',
          values: formValuesFromBody(request.body),
          error: error.message,
          status: error.statusCode,
        });
      }
      return reply.redirect('/employees?notice=employee-created');
    },
  );

  app.get(
    '/employees/:id/edit',
    withPermission('employee:update'),
    (request, reply) => {
      const id = parseId(request.params.id);
      if (!id) return reply.callNotFound();

      const employee = getEmployee(db, id);
      if (!employee) return reply.callNotFound();
      if (employee.status !== 'active') return reply.redirect('/employees/archived');

      return renderForm(request, reply, {
        mode: 'edit',
        employee,
        values: formValuesFromEmployee(employee),
      });
    },
  );

  app.post(
    '/employees/:id',
    withPermission('employee:update'),
    (request, reply) => {
      const id = parseId(request.params.id);
      if (!id) return reply.callNotFound();

      try {
        updateEmployee(db, request.user, id, request.body ?? {}, {
          cipher: cipher(),
          ip: request.ip,
        });
      } catch (error) {
        if (!(error instanceof EmployeeError)) throw error;
        const employee = getEmployee(db, id);
        if (!employee) return reply.callNotFound();
        return renderForm(request, reply, {
          mode: 'edit',
          employee,
          values: formValuesFromBody(request.body),
          error: error.message,
          status: error.statusCode,
        });
      }
      return reply.redirect('/employees?notice=employee-updated');
    },
  );

  app.post(
    '/employees/:id/archive',
    withPermission('employee:archive'),
    (request, reply) => {
      const id = parseId(request.params.id);
      if (!id) return reply.callNotFound();

      try {
        archiveEmployee(db, request.user, id, request.ip);
      } catch (error) {
        if (!(error instanceof EmployeeError)) throw error;
        return renderList(request, reply, { error: error.message, status: error.statusCode });
      }
      return reply.redirect('/employees?notice=employee-archived');
    },
  );

  // Working / Not working (Director): the last working day, then the final pay, then archive.
  app.post('/employees/:id/not-working', withPermission('employee:archive'), (request, reply) => {
    const id = parseId(request.params.id);
    if (!id) return reply.callNotFound();
    try {
      markNotWorking(db, request.user, id, request.body?.left_on, request.ip);
    } catch (error) {
      if (!(error instanceof EmployeeError)) throw error;
      const employee = getEmployee(db, id);
      if (!employee) return reply.callNotFound();
      return renderForm(request, reply, {
        mode: 'edit',
        employee,
        values: formValuesFromEmployee(employee),
        error: error.message,
        status: error.statusCode,
      });
    }
    return reply.redirect('/employees?notice=employee-not-working');
  });

  app.post('/employees/:id/return-to-work', withPermission('employee:archive'), (request, reply) => {
    const id = parseId(request.params.id);
    if (!id) return reply.callNotFound();
    try {
      returnToWork(db, request.user, id, request.ip);
    } catch (error) {
      if (!(error instanceof EmployeeError)) throw error;
      return renderList(request, reply, { error: error.message, status: error.statusCode });
    }
    return reply.redirect('/employees?notice=employee-working');
  });

  app.post(
    '/employees/:id/restore',
    withPermission('employee:restore'),
    (request, reply) => {
      const id = parseId(request.params.id);
      if (!id) return reply.callNotFound();

      try {
        restoreEmployee(db, request.user, id, request.ip);
      } catch (error) {
        if (!(error instanceof EmployeeError)) throw error;
        return renderArchived(request, reply, { error: error.message, status: error.statusCode });
      }
      return reply.redirect('/employees/archived?notice=employee-restored');
    },
  );

  app.post(
    '/employees/:id/reveal-aadhaar',
    withPermission('employee:reveal_aadhaar'),
    (request, reply) => {
      const id = parseId(request.params.id);
      if (!id) return reply.callNotFound();

      const employee = getEmployee(db, id);
      if (!employee) return reply.callNotFound();

      let revealedAadhaar = '';
      try {
        revealedAadhaar = revealAadhaar(db, request.user, id, {
          cipher: cipher(),
          ip: request.ip,
        });
      } catch (error) {
        if (!(error instanceof EmployeeError)) throw error;
        return renderForm(request, reply, {
          mode: 'edit',
          employee,
          values: formValuesFromEmployee(employee),
          error: error.message,
          status: error.statusCode,
        });
      }

      return renderForm(request, reply, {
        mode: 'edit',
        employee,
        values: formValuesFromEmployee(employee),
        revealedAadhaar,
      });
    },
  );
}
