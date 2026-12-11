import WorkReportPage from "@/components/WorkReportPage";

export const dynamic = "force-dynamic";

// Marketing → SEO Work Report (Super Admin / Sub Admin): what each SEO member logged in Update Work
export default function SeoReportPage({ searchParams }: { searchParams: Promise<{ [k: string]: string | string[] | undefined }> }) {
  return <WorkReportPage kind="SEO" searchParams={searchParams} />;
}
