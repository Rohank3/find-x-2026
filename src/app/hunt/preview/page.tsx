import { notFound, redirect } from "next/navigation";
import { getServerSession } from "next-auth";
import { authOptions, getAuthoritativeOrganizer } from "@/lib/auth";
import HuntPreviewClient from "./HuntPreviewClient";

export const dynamic = "force-dynamic";

export default async function HuntPreviewPage() {
  // In production environments, completely block this sandbox route
  if (process.env.NODE_ENV === "production") {
    notFound();
  }

  // Strictly require authenticated organizer session verified against DB + ADMIN_EMAILS
  const session = await getServerSession(authOptions);
  const organizer = await getAuthoritativeOrganizer(session);
  if (!organizer) {
    redirect("/hunt");
  }

  return <HuntPreviewClient />;
}
