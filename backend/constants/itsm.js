/**
 * Canonical ITSM constants shared across Node.js services, routes, and validation.
 * Kept aligned with PostgreSQL CHECK constraints and Python config.py.
 */

const ROLES = Object.freeze(['employee', 'agent', 'admin']);

const PRIORITIES = Object.freeze(['Critical', 'High', 'Medium', 'Low']);

const STATUSES = Object.freeze([
  'Open',
  'Pending',
  'In Progress',
  'Resolved',
  'Resolved (Autonomous)',
  'Closed'
]);

const ACTIVE_STATUSES = Object.freeze(['Open', 'Pending', 'In Progress']);
const RESOLVED_STATUSES = Object.freeze(['Resolved', 'Resolved (Autonomous)', 'Closed']);

const CATEGORIES = Object.freeze([
  'Networking',
  'Hardware',
  'Email & Collaboration',
  'Application Support',
  'Infrastructure',
  'Cybersecurity',
  'Management',
  'Accounts'
]);

const DEPARTMENTS = Object.freeze([
  'Networking Team',
  'Hardware Support Team',
  'Email & Collaboration Team',
  'Application Support Team',
  'Infrastructure Team',
  'Cybersecurity Team',
  'Management Team',
  'Accounts Team'
]);

// Approved departments for Admin-created IT Support Agent accounts
const AGENT_DEPARTMENTS = Object.freeze([
  'Networking',
  'Software',
  'Hardware',
  'Security'
]);

const WORKFLOW_STAGES = Object.freeze([
  'OPEN',
  'ASSIGNED',
  'IN_PROGRESS',
  'WAITING_EMPLOYEE',
  'RESOLVED_PENDING_ADMIN',
  'CLOSED'
]);

const CATEGORY_TO_AGENT_DEPT = Object.freeze({
  Networking: 'Networking',
  Hardware: 'Hardware',
  Cybersecurity: 'Security',
  'Email & Collaboration': 'Software',
  'Application Support': 'Software',
  Infrastructure: 'Software',
  Accounts: 'Software',
  Management: 'Software'
});

const AGENT_DEPT_TO_TEAM = Object.freeze({
  Networking: 'Networking Team',
  Software: 'Application Support Team',
  Hardware: 'Hardware Support Team',
  Security: 'Cybersecurity Team'
});

function recommendAgentDepartment(category, explicitDepartment) {
  if (explicitDepartment && AGENT_DEPARTMENTS.includes(explicitDepartment)) {
    return explicitDepartment;
  }
  const normalized = normalizeCategory(category);
  return CATEGORY_TO_AGENT_DEPT[normalized] || 'Software';
}

// Approved organizational departments for employee self-registration and profile selection
const EMPLOYEE_DEPARTMENTS = Object.freeze([
  'Engineering',
  'IT Support',
  'IT Administration',
  'Finance',
  'Human Resources',
  'Operations',
  'Testing',
  'Security',
  'Product',
  'Sales',
  'Marketing',
  'Legal',
  'Customer Support',
  'SRE',
  'General',
  ...DEPARTMENTS
]);

const SENTIMENTS = Object.freeze(['Positive', 'Neutral', 'Frustrated', 'Angry']);
const EMOTIONS = Object.freeze(['Calm', 'Anxious', 'Frustrated', 'Upset', 'Positive', 'Neutral', 'Angry']);

const RUNBOOK_ACTIONS = Object.freeze([
  'flush_dns_vpn',
  'okta_password_reset',
  'restart_service',
  'reprovision_email',
  'none'
]);

const SLA_TARGETS_HOURS = Object.freeze({
  Critical: { response: 0.5, resolution: 2 },
  High: { response: 1, resolution: 4 },
  Medium: { response: 4, resolution: 12 },
  Low: { response: 4, resolution: 12 }
});

const CATEGORY_TO_TEAM = Object.freeze({
  Networking: 'Networking Team',
  Hardware: 'Hardware Support Team',
  'Email & Collaboration': 'Email & Collaboration Team',
  'Application Support': 'Application Support Team',
  Infrastructure: 'Infrastructure Team',
  Cybersecurity: 'Cybersecurity Team',
  Management: 'Management Team',
  Accounts: 'Accounts Team'
});

const CATEGORY_ALIASES = Object.freeze({
  network: 'Networking',
  networking: 'Networking',
  vpn: 'Networking',
  software: 'Application Support',
  'software & applications': 'Application Support',
  application: 'Application Support',
  'application support': 'Application Support',
  authentication: 'Application Support',
  'access & security': 'Cybersecurity',
  'access & iam': 'Application Support',
  security: 'Cybersecurity',
  cybersecurity: 'Cybersecurity',
  hardware: 'Hardware',
  email: 'Email & Collaboration',
  'email & collab': 'Email & Collaboration',
  'email & collaboration': 'Email & Collaboration',
  cloud: 'Infrastructure',
  'cloud / aws': 'Infrastructure',
  infrastructure: 'Infrastructure',
  billing: 'Accounts',
  finance: 'Accounts',
  payroll: 'Accounts',
  accounts: 'Accounts',
  management: 'Management'
});

const STATUS_ALIASES = Object.freeze({
  open: 'Open',
  pending: 'Pending',
  'work in progress': 'In Progress',
  'in progress': 'In Progress',
  resolved: 'Resolved',
  'resolved (autonomous)': 'Resolved (Autonomous)',
  closed: 'Closed'
});

const RUNBOOK_DEFINITIONS = Object.freeze({
  flush_dns_vpn: {
    name: 'Network Adapter & DNS Auto-Remediation',
    description: 'Simulated playbook: flushes DNS cache, resets TAP/TUN interfaces, and invalidates stale gateway routes.',
    actionSteps: [
      '[SIMULATED] Would dispatch ipconfig /flushdns to client workstation endpoint',
      '[SIMULATED] Would purge stale GlobalProtect VPN socket leases',
      '[SIMULATED] Would re-synchronize split-tunnel routes',
      '[SIMULATED] Would verify endpoint connectivity via health check'
    ],
    executionMode: 'simulated'
  },
  okta_password_reset: {
    name: 'Identity & Access Self-Healing Workflow',
    description: 'Simulated playbook: validates MFA challenge, clears AD lockout flag, and issues temporary token.',
    actionSteps: [
      '[SIMULATED] Would validate Okta MFA push confirmation',
      '[SIMULATED] Would clear Active Directory lockout flag',
      '[SIMULATED] Would issue temporary credential via secure channel',
      '[SIMULATED] Would re-enable SSO access across corporate portal'
    ],
    executionMode: 'simulated'
  },
  restart_service: {
    name: 'Application Service Daemon Health Check & Restart',
    description: 'Simulated playbook: restarts crashed daemon, checks process memory, and clears lock files.',
    actionSteps: [
      '[SIMULATED] Would capture application crash dump stack trace',
      '[SIMULATED] Would terminate orphaned daemon PID',
      '[SIMULATED] Would flush session cache and stale lock files',
      '[SIMULATED] Would restart daemon and verify HTTP 200 health check'
    ],
    executionMode: 'simulated'
  },
  reprovision_email: {
    name: 'Exchange Online Autodiscover Profile Reprovision',
    description: 'Simulated playbook: rebuilds Outlook profile and re-establishes OAuth2 sync.',
    actionSteps: [
      '[SIMULATED] Would back up local OST cache index',
      '[SIMULATED] Would invalidate expired Exchange autodiscover tokens',
      '[SIMULATED] Would re-negotiate OAuth2 ticket with Microsoft 365',
      '[SIMULATED] Would trigger initial folder sync pipeline'
    ],
    executionMode: 'simulated'
  }
});

function isValidCategoryInput(input) {
  if (!input || typeof input !== 'string') return false;
  const trimmed = input.trim();
  if (!trimmed) return false;
  return CATEGORIES.includes(trimmed) || Boolean(CATEGORY_ALIASES[trimmed.toLowerCase()]);
}

function normalizeCategory(input) {
  if (!input || typeof input !== 'string') return 'Application Support';
  const trimmed = input.trim();
  if (CATEGORIES.includes(trimmed)) return trimmed;
  return CATEGORY_ALIASES[trimmed.toLowerCase()] || 'Application Support';
}

function normalizeStatus(input) {
  if (!input || typeof input !== 'string') return 'Open';
  const trimmed = input.trim();
  if (STATUSES.includes(trimmed)) return trimmed;
  return STATUS_ALIASES[trimmed.toLowerCase()] || null;
}

function normalizePriority(input) {
  if (!input || typeof input !== 'string') return 'Medium';
  const match = PRIORITIES.find((p) => p.toLowerCase() === input.trim().toLowerCase());
  return match || null;
}

function normalizeSentiment(input) {
  if (!input || typeof input !== 'string') return 'Neutral';
  const match = SENTIMENTS.find((s) => s.toLowerCase() === input.trim().toLowerCase());
  return match || 'Neutral';
}

function normalizeRunbook(input) {
  if (!input || typeof input !== 'string') return 'none';
  const trimmed = input.trim();
  return RUNBOOK_ACTIONS.includes(trimmed) ? trimmed : 'none';
}

function defaultTeamForCategory(category) {
  return CATEGORY_TO_TEAM[normalizeCategory(category)] || 'Application Support Team';
}

module.exports = {
  ROLES,
  PRIORITIES,
  STATUSES,
  ACTIVE_STATUSES,
  RESOLVED_STATUSES,
  CATEGORIES,
  DEPARTMENTS,
  AGENT_DEPARTMENTS,
  WORKFLOW_STAGES,
  CATEGORY_TO_AGENT_DEPT,
  AGENT_DEPT_TO_TEAM,
  EMPLOYEE_DEPARTMENTS,
  SENTIMENTS,
  EMOTIONS,
  RUNBOOK_ACTIONS,
  SLA_TARGETS_HOURS,
  CATEGORY_TO_TEAM,
  RUNBOOK_DEFINITIONS,
  normalizeCategory,
  isValidCategoryInput,
  normalizeStatus,
  normalizePriority,
  normalizeSentiment,
  normalizeRunbook,
  defaultTeamForCategory,
  recommendAgentDepartment
};
