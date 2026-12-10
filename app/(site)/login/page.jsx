import Link from "next/link";
import { redirect } from "next/navigation";

import { getT } from "@/lib/i18n/server";
import { getViewer } from "@/lib/auth";
import { SIGN_IN_OPEN } from "@/lib/features";
import PageIntro from "@/components/site/PageIntro";
import MemberSignInForm from "./MemberSignInForm";

export const metadata = { title: "Volunteer sign in" };

/**
 * The front door for members (volunteers): the phone number they registered
 * with, then their 5-digit passcode. The first time (or after "Forgot
 * passcode") a text code proves the phone and they choose a passcode.
 */
export default async function VolunteerLogin({ searchParams }) {
  if (await getViewer()) redirect("/workspace");
  // Sign-in is closed for launch: send people to Join instead (see lib/features.js).
  if (!SIGN_IN_OPEN) redirect("/volunteer");
  const t = await getT();
  // Demo sign-in hints only on a development machine running the demo data.
  const demo = process.env.NODE_ENV !== "production" && process.env.SEED_DEMO === "1"
    ? [["Volunteer (verified)", "0803 123 4567", "Abdulrahman Ọlabisi"]]
    : null;
  return (
    <>
      <PageIntro title={t("Volunteer sign in")} lead={t("Enter the phone number you registered with, then your 5-digit passcode. First time here? We'll text you a code so you can set one.")} />
      <div className="container-page space-y-6 [&>*]:max-w-lg">
        <MemberSignInForm demo={demo} initialPhone={String((await searchParams).phone ?? "").slice(0, 40)} />
        <p className="text-[15px] text-ink-muted">
          {t("Not registered yet?")} <Link href="/volunteer" className="link">{t("Join as a volunteer")}</Link>
          {" · "}
          <Link href="/signin" className="link">{t("Campaign coordinator sign in")}</Link>
        </p>
      </div>
    </>
  );
}
