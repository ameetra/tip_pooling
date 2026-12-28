export type EmployeeRole = 'SERVER' | 'SHIFT_LEAD' | 'BUSSER' | 'EXPEDITOR';

export interface EmployeeRoleRate {
  id: string;
  role: EmployeeRole;
  hourlyRate: number;
}

export interface EmployeeRateHistory {
  id: string;
  role: EmployeeRole;
  hourlyRate: number;
  effectiveDate: string;
  createdAt: string;
}

export interface Employee {
  id: string;
  tenantId: string;
  name: string;
  email: string;
  role: EmployeeRole;
  hourlyRate: number; // legacy primary-role rate
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
  roleRates?: EmployeeRoleRate[];
  rateHistory?: EmployeeRateHistory[];
}

export interface RoleRateInput {
  role: EmployeeRole;
  hourlyRate: number;
}

export interface CreateEmployeeInput {
  name: string;
  email: string;
  role: EmployeeRole;
  rates: RoleRateInput[];
}

export interface UpdateEmployeeInput {
  name?: string;
  email?: string;
  role?: EmployeeRole;
}

// Bringing a deactivated employee back: the role and every rate are entered again.
export interface ReactivateEmployeeInput {
  role: EmployeeRole;
  rates: RoleRateInput[];
  effectiveDate: string;
}

export interface SetRoleRatesInput {
  rates: RoleRateInput[];
  effectiveDate?: string;
}

export interface SupportStaffConfig {
  id: string;
  tenantId: string;
  role: 'BUSSER' | 'EXPEDITOR';
  percentage: number;
  effectiveDate: string;
  createdAt: string;
}

export type ShiftHoursDay = 'sun' | 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat';

export interface ShiftHoursConfig {
  supportSplitMode: 'POOLED' | 'PER_PERSON';
  defaults: Record<ShiftHoursDay, number | null>;
}

export interface TipEntry {
  id: string;
  tenantId: string;
  entryDate: string;
  poolName: string; // '' is the date's regular pool
  cashInRegister: number;
  cashSales: number;
  cashTips: number;
  posTips: number;
  shiftHours: number | null;
  isDeleted: boolean;
  deletedAt: string | null;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

// Per-role stint within a calculation result.
export interface StintResult {
  employeeId: string;
  name: string;
  role: EmployeeRole;
  hours: number;
  hourlyRate: number;
  wage: number;
  baseTips: number;
  supportTipsGiven: number;
  supportTipsReceived: number;
  finalTips: number;
  totalPay: number;
}

// Per-employee aggregate — one row per employee per day.
export interface EmployeeResult {
  employeeId: string;
  name: string;
  roles: EmployeeRole[];
  totalHours: number;
  totalWage: number;
  totalTips: number;
  totalPay: number;
  effectiveHourlyRate: number;
  stints: StintResult[];
}

export interface TipPreviewResponse {
  entryDate: string;
  cashTips: number;
  posTips: number;
  totalTipPool: number;
  results: EmployeeResult[];
}

export interface EmployeeStintEntry {
  employeeId: string;
  role: EmployeeRole;
  hoursWorked: number;
}

export interface TipPool {
  id: string;
  poolName: string;
  published: boolean;
  totalTipPool: number;
  employees: string[];
}

export interface TipEntryInput {
  entryDate: string;
  poolName: string;
  cashInRegister: number;
  cashSales: number;
  cashTips: number;
  posTips: number;
  shiftHours?: number;
  employees: EmployeeStintEntry[];
}

export interface TipEntryDetail extends TipEntry {
  tipCalculations: {
    id: string;
    employeeId: string;
    roleOnDay: string;
    totalHours: number;
    hourlyPay: number;
    baseTips: number;
    supportTipsGiven: number;
    supportTipsReceived: number;
    finalTips: number;
    totalPay: number;
    effectiveHourlyRate: number;
    employee: { id: string; name: string; email: string; role: string };
  }[];
}

export interface PayrollRow {
  employeeId: string;
  name: string;
  email: string;
  daysWorked: number;
  hours: number;
  totalTips: number;
}

export type DeleteReason = 'WRONG_HOURS' | 'WRONG_EMPLOYEES' | 'WRONG_TIPS' | 'WRONG_DATE' | 'OTHER';

export interface DeletedEntriesReport {
  entries: {
    id: string; entryDate: string; poolName: string; publishedAt: string; deletedAt: string;
    deletedByEmail: string | null; deleteReason: DeleteReason | null; deleteNote: string | null; totalTipPool: number;
  }[];
  byUser: { email: string; count: number; reasons: Partial<Record<DeleteReason, number>> }[];
}

export interface PayrollReport {
  startDate: string;
  endDate: string;
  publishedEntries: number;
  employees: PayrollRow[];
  totalTips: number;
  unpublished: { id: string; entryDate: string; poolName: string }[];
}

export type BillField = 'bills100' | 'bills50' | 'bills20' | 'bills10' | 'bills5' | 'bills2' | 'bills1';

export type CashCountInput = Record<BillField, number> & { coins: number; deposit: string; comments: string };

export interface CashCount extends Record<BillField, number> {
  id: string;
  entryDate: string;
  poolName: string;
  expectedAmount: number;
  coins: number;
  countedTotal: number;
  deposit: string | null;
  comments: string | null;
  countedByEmail: string | null;
  createdAt: string;
}

export interface CashCountRow {
  entryDate: string;
  poolName: string;
  currentExpected: number | null; // Cash in Register + Cash Tips on the day's tip entry now (null: no tip entry)
  count: CashCount | null;
  billsTotal: number | null; // counted total without coins, the amount that goes to the bank
  variance: number | null; // counted - expected at the time of counting
  status: 'NOT_COUNTED' | 'MATCHES' | 'SHORT' | 'OVER';
  entryChanged: boolean;
  noEntry: boolean;
}
