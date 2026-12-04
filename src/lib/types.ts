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
