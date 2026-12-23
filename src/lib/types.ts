export type Mosque = {
  id: string;
  name: string;
  slug: string;
  logoUrl: string;
  createdAt: string;
  updatedAt: string;
};

export type PublicMosqueSummary = {
  id: string;
  name: string;
  slug: string;
  logoUrl: string;
  resultsPublic: boolean;
  createdAt: string;
};

export type MosqueDayAttendanceItem = {
  id: string;
  studentId: string;
  studentName: string;
  recordedByName: string;
  createdAt: string;
};

export type MosqueOverviewItem = {
  mosque: PublicMosqueSummary & { teacherEntryEnabled: boolean; updatedAt: string };
  studentsCount: number;
  teachersCount: number;
  subAdminsCount: number;
  attendanceCountOnDate: number;
  attendanceOnDate: MosqueDayAttendanceItem[];
};

export type PlatformOverviewResponse = {
  date: string;
  totals: {
    mosquesCount: number;
    studentsCount: number;
    teachersCount: number;
    subAdminsCount: number;
    attendanceOnDateCount: number;
  };
  mosques: MosqueOverviewItem[];
};

export type Student = { id: string; full_name: string; created_at: string };
export type AttendanceRow = {
  id: string;
  student_id: string;
  attended_on: string;
  created_at: string;
};

export type StaffRole = "admin" | "teacher";

export type StaffSessionUser = {
  id: string;
  name: string;
  username: string;
  email?: string | null;
  firebaseLinked?: boolean;
  role: StaffRole;
  isPrimaryAdmin: boolean;
  mosqueId: string | null;
  mosqueName?: string | null;
  mosqueLogoUrl?: string | null;
};

export type StaffAccountView = {
  id: string;
  uid?: string | null;
  name: string;
  username: string;
  email?: string | null;
  firebaseLinked?: boolean;
  role: StaffRole;
  isPrimaryAdmin: boolean;
  mosqueId: string | null;
  mosqueName?: string | null;
  createdAt: string;
  updatedAt: string;
  suspended?: boolean;
};

export type StaffRecordingItem = {
  id: string;
  teacherId: string;
  teacherUsername: string;
  teacherName: string;
  studentId: string;
  studentName: string;
  attendedOn: string;
  recordedAt: string;
};

export type DetailedAttendanceRow = {
  id: string;
  student_id: string;
  student_name: string;
  attended_on: string;
  created_at: string;
  recorded_by_uid: string;
  recorded_by_name: string;
  recorded_by_email: string;
};

export type StaffReportRole = StaffRole | "external";

export type StaffAttendanceReportPreset = "all" | "today" | "7d" | "30d" | "custom";

export type StaffAttendanceReportRow = {
  key: string;
  staffId: string | null;
  uid: string | null;
  name: string;
  username: string;
  role: StaffReportRole;
  isPrimaryAdmin: boolean;
  totalRecordings: number;
  uniqueStudents: number;
  activeDays: number;
  lastRecordedOn: string | null;
  lastRecordedAt: string | null;
  records: DetailedAttendanceRow[];
};

export type StaffAttendanceReportSummary = {
  totalRecordings: number;
  teachersRecordings: number;
  adminsRecordings: number;
  externalRecordings: number;
  totalStaffCount: number;
  activeStaffCount: number;
  teachersCount: number;
  adminsCount: number;
  externalCount: number;
  maxRecordings: number;
};

export type StaffAttendanceReportResult = {
  rows: StaffAttendanceReportRow[];
  summary: StaffAttendanceReportSummary;
};
