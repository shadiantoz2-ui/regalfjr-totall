import { Link } from "@tanstack/react-router";
import { Building2, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";

export function NoMosqueSelectedCard() {
  return (
    <section className="rounded-[2rem] border border-primary/25 p-8 text-center surface">
      <div className="mx-auto grid size-16 place-items-center rounded-2xl border border-primary/35 bg-primary/10 text-primary">
        <Building2 className="size-8" />
      </div>
      <h2 className="font-display mt-4 text-2xl text-foreground">أضف مسجداً للبدء</h2>
      <p className="mx-auto mt-2 max-w-md text-sm text-muted-foreground">
        لم يتم اختيار أو إضافة أي مسجد حتى الآن. انتقل إلى لوحة المدير الأساسي لإضافة مسجدك الأول
        وإدارته.
      </p>
      <Button asChild variant="gold" size="lg" className="mt-5 rounded-xl">
        <Link to="/overview">
          <Plus className="size-4" /> لوحة جميع المساجد
        </Link>
      </Button>
    </section>
  );
}
