import { neonPanelRequest, NeonPanelApiError } from '../../../../clients/neonpanel-api';

interface CompanyEntry {
  id?: number;
  company_id?: number;
  companyId?: number;
  uuid?: string;
  name?: string;
}

const COMPANIES_PER_PAGE = 60;
const MAX_COMPANY_PAGES = 20;

export async function resolveCompanyUuid(
  opts: { company_id?: number; companyUuid?: string },
  token: string,
): Promise<string> {
  if (opts.companyUuid) return opts.companyUuid;

  if (!opts.company_id) {
    throw new NeonPanelApiError('Either company_id or companyUuid must be provided', {
      status: 400,
      code: 'missing_company_identifier',
    });
  }

  const idOf = (company: CompanyEntry) => company.company_id ?? company.companyId ?? company.id;
  // Page through the list: a user can have access to more companies than fit on one page.
  // Stops on a short page, or on a page with no new companies in case the API ignores paging.
  const seen = new Set<number | undefined>();
  let match: CompanyEntry | undefined;
  for (let page = 1; page <= MAX_COMPANY_PAGES && !match; page += 1) {
    const response = await neonPanelRequest<{ data?: CompanyEntry[] }>({
      token,
      path: '/api/v1/companies',
      query: { per_page: COMPANIES_PER_PAGE, page },
    });
    const companies = Array.isArray(response?.data) ? response.data : [];
    match = companies.find((company) => idOf(company) === opts.company_id);
    const fresh = companies.filter((company) => !seen.has(idOf(company)));
    fresh.forEach((company) => seen.add(idOf(company)));
    if (companies.length < COMPANIES_PER_PAGE || fresh.length === 0) break;
  }

  if (!match?.uuid) {
    throw new NeonPanelApiError(`Company with id ${opts.company_id} not found or has no UUID.`, {
      status: 404,
      code: 'company_not_found',
    });
  }

  return match.uuid;
}
