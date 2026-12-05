import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildRunQueryEndpoint,
  listFirestoreCollectionRest,
  listMosqueAttendanceRest,
  listMosqueStudentsRest,
} from "@/lib/firebase/rest.server";

describe("Firestore REST :runQuery helpers", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("builds :runQuery endpoints for root collections and subcollections", () => {
    const root = buildRunQueryEndpoint("mosques");
    expect(root.collectionId).toBe("mosques");
    expect(root.url).toMatch(/\/documents:runQuery$/);

    const sub = buildRunQueryEndpoint("mosques/J1wUbndZ73TRAlt8QQxZ/students");
    expect(sub.collectionId).toBe("students");
    expect(sub.url).toMatch(/\/documents\/mosques\/J1wUbndZ73TRAlt8QQxZ:runQuery$/);
  });

  it("lists mosque students and attendance via :runQuery POST instead of documents.list GET", async () => {
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      expect(init?.method).toBe("POST");
      expect(url).toMatch(/\/documents\/mosques\/J1wUbndZ73TRAlt8QQxZ:runQuery$/);

      const body = JSON.parse(String(init?.body ?? "{}")) as {
        structuredQuery?: { from?: Array<{ collectionId?: string }> };
      };
      const col = body.structuredQuery?.from?.[0]?.collectionId;

      if (col === "students") {
        return new Response(
          JSON.stringify([
            {
              document: {
                name: "projects/p/databases/d/documents/mosques/J1wUbndZ73TRAlt8QQxZ/students/s2",
                fields: {
                  full_name: { stringValue: "أحمد علي" },
                  createdAt: { timestampValue: "2026-12-01T00:00:00.000Z" },
                },
              },
            },
            {
              document: {
                name: "projects/p/databases/d/documents/mosques/J1wUbndZ73TRAlt8QQxZ/students/s1",
                fields: {
                  full_name: { stringValue: "إبراهيم حسن" },
                  createdAt: { timestampValue: "2026-12-02T00:00:00.000Z" },
                },
              },
            },
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      return new Response(
        JSON.stringify([
          {
            document: {
              name: "projects/p/databases/d/documents/mosques/J1wUbndZ73TRAlt8QQxZ/attendance/2026-12-04_s2",
              fields: {
                student_id: { stringValue: "s2" },
                attended_on: { stringValue: "2026-12-04" },
                createdAt: { timestampValue: "2026-12-04T05:00:00.000Z" },
              },
            },
          },
        ]),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    vi.stubGlobal("fetch", fetchMock);

    const students = await listMosqueStudentsRest("test-token", "J1wUbndZ73TRAlt8QQxZ");
    expect(students).toEqual([
      { id: "s1", full_name: "إبراهيم حسن", created_at: "2026-12-02T00:00:00.000Z" },
      { id: "s2", full_name: "أحمد علي", created_at: "2026-12-01T00:00:00.000Z" },
    ]);

    const attendance = await listMosqueAttendanceRest("test-token", "J1wUbndZ73TRAlt8QQxZ");
    expect(attendance).toEqual([
      {
        id: "2026-12-04_s2",
        student_id: "s2",
        attended_on: "2026-12-04",
        created_at: "2026-12-04T05:00:00.000Z",
      },
    ]);
  });

  it("handles empty :runQuery results and paginates full pages with startAt cursor", async () => {
    let callCount = 0;
    const fetchMock = vi.fn(async (_input: string | URL, init?: RequestInit) => {
      callCount += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        structuredQuery?: { startAt?: { values?: Array<{ referenceValue?: string }> } };
      };
      if (callCount === 1) {
        expect(body.structuredQuery?.startAt).toBeUndefined();
        const page = Array.from({ length: 1000 }, (_, i) => ({
          document: {
            name: `projects/p/databases/d/documents/mosques/m1/attendance/doc_${String(i).padStart(4, "0")}`,
            fields: { student_id: { stringValue: `s_${i}` } },
          },
        }));
        return new Response(JSON.stringify(page), { status: 200 });
      }
      if (callCount === 2) {
        expect(body.structuredQuery?.startAt?.values?.[0]?.referenceValue).toBe(
          "projects/p/databases/d/documents/mosques/m1/attendance/doc_0999",
        );
        return new Response(JSON.stringify([{ readTime: "2026-12-04T00:00:00Z" }]), {
          status: 200,
        });
      }
      throw new Error("unexpected extra page call");
    });

    vi.stubGlobal("fetch", fetchMock);
    const docs = await listFirestoreCollectionRest("test-token", "mosques/m1/attendance");
    expect(docs).toHaveLength(1000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("throws descriptive error when :runQuery returns 403", async () => {
    const fetchMock = vi.fn(async () => new Response('{"error":{"code":403}}', { status: 403 }));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", fetchMock);

    await expect(listMosqueStudentsRest("bad-token", "J1wUbndZ73TRAlt8QQxZ")).rejects.toThrow(
      "Firestore REST LIST mosques/J1wUbndZ73TRAlt8QQxZ/students failed: 403",
    );
    expect(errSpy).toHaveBeenCalledTimes(1);
    errSpy.mockRestore();
  });
});
