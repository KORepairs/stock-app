// Production and development gates for the Inventory Add submission table.
// This module does not connect to a database and does not import pg.

export const DEVELOPMENT_CONFIRMATION = 'YES_CREATE_INVENTORY_ADD_SUBMISSIONS_IN_DEVELOPMENT';
export const PRODUCTION_CONFIRMATION = 'YES_CREATE_INVENTORY_ADD_SUBMISSIONS_IN_PRODUCTION';

export const FORBIDDEN_DEVELOPMENT_DATABASES = ['railway', 'stocktake_workbook_test'];

export const BACKUP_CSV_TABLES = [
  'products',
  'refurb_items',
  'refurb_details',
  'sales',
  'trade_ins',
  'customers',
  'ebay_updates',
];

export const INVENTORY_ADD_SUBMISSION_COLUMN_TYPES = {
  submission_id: { udt: 'uuid', nullable: false },
  fingerprint: { udt: 'text', nullable: false },
  state: { udt: 'text', nullable: false },
  response_status: { udt: 'int4', nullable: false },
  response_body: { udt: 'jsonb', nullable: false },
  created_at: { udt: 'timestamptz', nullable: false },
  completed_at: { udt: 'timestamptz', nullable: true },
};

// Same Stock App identities used by the customer ID image migration.
export const RAILWAY_TARGETS = {
  production: {
    projectId: 'd80b5a23-83af-4426-b25b-379aaa6f16ef',
    environmentId: '7aedd905-6f2c-4822-8fcf-55698091e4c6',
    serviceId: '7a6b5a99-5ff7-4330-a295-bbc8ffb55598',
    serviceName: 'stock-app',
    databaseName: 'railway',
  },
  development: {
    projectId: 'ca319819-6a73-455d-b493-3495e76eed17',
    environmentId: 'f672e6aa-6b80-4122-a69c-1951640a7459',
    serviceId: '82c3dfa9-85c8-4da1-a53b-f62273e27738',
    serviceName: 'stock-app-dev',
  },
};

function text(env, key) {
  return String(env?.[key] ?? '').trim();
}

function refuse(message) {
  return { ok: false, message: `Refusing to migrate: ${message}` };
}

function productionIdsMentioned(values) {
  const production = RAILWAY_TARGETS.production;
  const known = new Set([
    production.projectId,
    production.environmentId,
    production.serviceId,
    production.serviceName,
  ]);
  return values.some((value) => known.has(value));
}

export function assessInventoryAddMigration(env = {}) {
  const nodeEnv = text(env, 'NODE_ENV');
  if (nodeEnv !== 'development' && nodeEnv !== 'production') {
    return refuse('NODE_ENV must be exactly development or production.');
  }

  const confirmation = text(env, 'ALLOW_INVENTORY_ADD_SUBMISSIONS');
  const expectedConfirmation =
    nodeEnv === 'production' ? PRODUCTION_CONFIRMATION : DEVELOPMENT_CONFIRMATION;
  if (confirmation !== expectedConfirmation) {
    return refuse(
      `ALLOW_INVENTORY_ADD_SUBMISSIONS must be exactly ${expectedConfirmation}.`
    );
  }

  const databaseName = text(env, 'INVENTORY_ADD_SUBMISSIONS_DATABASE');
  if (!databaseName) {
    return refuse('INVENTORY_ADD_SUBMISSIONS_DATABASE must name the intended database.');
  }

  const injected = {
    projectId: text(env, 'RAILWAY_PROJECT_ID'),
    environmentId: text(env, 'RAILWAY_ENVIRONMENT_ID'),
    serviceId: text(env, 'RAILWAY_SERVICE_ID'),
    serviceName: text(env, 'RAILWAY_SERVICE_NAME'),
  };
  const confirmed = {
    projectId: text(env, 'INVENTORY_ADD_SUBMISSIONS_RAILWAY_PROJECT'),
    environmentId: text(env, 'INVENTORY_ADD_SUBMISSIONS_RAILWAY_ENVIRONMENT'),
    serviceId: text(env, 'INVENTORY_ADD_SUBMISSIONS_RAILWAY_SERVICE'),
  };
  const identityValues = [...Object.values(injected), ...Object.values(confirmed)];

  if (nodeEnv === 'development') {
    if (FORBIDDEN_DEVELOPMENT_DATABASES.includes(databaseName)) {
      return refuse(
        'INVENTORY_ADD_SUBMISSIONS_DATABASE must name a disposable development database.'
      );
    }
    if (productionIdsMentioned(identityValues)) {
      return refuse('development migration cannot target Stock App production.');
    }
    const development = RAILWAY_TARGETS.development;
    if (injected.projectId && injected.projectId !== development.projectId) {
      return refuse('Railway project does not match Stock App Development.');
    }
    if (injected.environmentId && injected.environmentId !== development.environmentId) {
      return refuse('Railway environment does not match Stock App Development.');
    }
    if (injected.serviceId && injected.serviceId !== development.serviceId) {
      return refuse('Railway service does not match the development application.');
    }
    if (injected.serviceName && injected.serviceName !== development.serviceName) {
      return refuse('Railway service does not match the development application.');
    }
    return { ok: true, mode: 'development', databaseName };
  }

  if (databaseName !== RAILWAY_TARGETS.production.databaseName) {
    return refuse('production migration must name the railway database.');
  }
  const production = RAILWAY_TARGETS.production;
  if (!injected.projectId || !injected.environmentId || !injected.serviceId || !injected.serviceName) {
    return refuse('production migration must name the Stock App Railway project, environment, and service.');
  }
  if (
    injected.projectId !== production.projectId
    || injected.environmentId !== production.environmentId
    || injected.serviceId !== production.serviceId
    || injected.serviceName !== production.serviceName
    || confirmed.projectId !== production.projectId
    || confirmed.environmentId !== production.environmentId
    || confirmed.serviceId !== production.serviceId
  ) {
    return refuse('Railway project, environment, or service does not match Stock App production.');
  }

  const backupId = Number(text(env, 'INVENTORY_ADD_SUBMISSIONS_BACKUP_ID'));
  if (!Number.isInteger(backupId) || backupId <= 0) {
    return refuse('INVENTORY_ADD_SUBMISSIONS_BACKUP_ID must be the stored production backup id.');
  }
  const notBefore = new Date(text(env, 'INVENTORY_ADD_SUBMISSIONS_BACKUP_NOT_BEFORE'));
  if (Number.isNaN(notBefore.getTime())) {
    return refuse('INVENTORY_ADD_SUBMISSIONS_BACKUP_NOT_BEFORE must be the time the backup had to be newer than.');
  }

  return {
    ok: true,
    mode: 'production',
    databaseName,
    backupId,
    notBefore,
  };
}

export function submissionSchemaProblems(columns, constraints) {
  const problems = [];
  const present = new Map((columns || []).map((column) => [String(column.column_name), column]));
  for (const [name, expected] of Object.entries(INVENTORY_ADD_SUBMISSION_COLUMN_TYPES)) {
    const column = present.get(name);
    if (!column) {
      problems.push(`missing ${name}`);
      continue;
    }
    if (String(column.udt_name) !== expected.udt) problems.push(`type ${name}`);
    const nullable = String(column.is_nullable) === 'YES';
    if (nullable !== expected.nullable) problems.push(`nullability ${name}`);
  }
  const defs = (constraints || []).map((constraint) => ({
    type: String(constraint.contype || ''),
    def: String(constraint.def || ''),
  }));
  const primary = defs.some(
    (constraint) => constraint.type === 'p' && /submission_id/i.test(constraint.def)
  );
  const stateCheck = defs.some(
    (constraint) =>
      constraint.type === 'c'
      && constraint.def.includes('pending')
      && constraint.def.includes('completed')
  );
  if (!primary) problems.push('primary key');
  if (!stateCheck) problems.push('state check');
  return problems;
}
