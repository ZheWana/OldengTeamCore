import { resolveConfig } from "vitepress";
import { verifyReleaseMetadata, verifyRepositoryLinks, verifySite } from "./docs-checks.mjs";

const { version } = verifyReleaseMetadata();
verifyRepositoryLinks();
const { site, outDir } = await resolveConfig("docs", "build", "production");
const links = site.themeConfig.sidebar.flatMap(group => group.items.map(item => item.link));
const { pages, sections } = await verifySite(outDir, site.base, links);
console.log(`Documentation ${version}: ${pages} public pages, ${sections} search sections, links and images verified`);
