import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { glob } from 'glob';

const root = fileURLToPath(new URL('../../', import.meta.url));
const exec = promisify(execFile);
const title = 'Layout "quotes" & </script> check';
const buildSha = '0123456789abcdef0123456789abcdef01234567';

function tags(html, name) {
    return [...html.matchAll(new RegExp(`<${name}\\b(?:[^>"']|"[^"]*"|'[^']*')*>`, 'g'))].map((match) => {
        const attributes = {};
        for (const attr of match[0].matchAll(/([\w-]+)=(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
            attributes[attr[1]] = attr[2] ?? attr[3] ?? attr[4];
        }
        return attributes;
    });
}

function schema(html) {
    return [...html.matchAll(/<script type=["']?application\/ld\+json["']?>(.*?)<\/script>/gs)].flatMap((match) => JSON.parse(match[1]));
}

function assertImagePreloads(html) {
    const preloads = tags(html, 'link').filter((tag) => tag.rel === 'preload' && tag.as === 'image');
    const expected = [];
    for (const image of tags(html, 'img').filter((tag) => tag.id === 'background-image' || tag.class?.includes('intro__avatar'))) {
        const picture = [...html.matchAll(/<picture>(.*?)<\/picture>/gs)].find((match) => tags(match[1], 'img').some((tag) => tag.src === image.src));
        const firstSource = picture && tags(picture[1], 'source')[0];
        expected.push({ href: firstSource ? firstSource.srcset : image.src, type: firstSource?.type });
    }
    assert.equal(preloads.length, expected.length);
    for (const image of expected) {
        const preload = preloads.find((tag) => tag.href === image.href);
        assert.ok(preload, `Missing preload for rendered image ${image.href}`);
        if (image.type) assert.equal(preload.type, image.type);
    }
}

test('generated layouts preserve structured types, public indexes, image selection and theme head settings', async (t) => {
    const temp = await mkdtemp(path.join(os.tmpdir(), 'sg-layouts-'));
    t.after(() => rm(temp, { recursive: true, force: true }));
    const content = path.join(temp, 'content');
    const assets = path.join(temp, 'assets');
    await cp(path.join(root, 'content'), content, { recursive: true });
    await cp(path.join(root, 'assets'), assets, { recursive: true });
    await mkdir(path.join(content, 'posts/layout-regression'), { recursive: true });
    await writeFile(
        path.join(content, 'posts/layout-regression/index.md'),
        JSON.stringify({
            title,
            date: '2020-01-01',
            description: 'Description <em>preferred</em>',
            summary: 'Summary fallback',
            tags: ['layout-check'],
            robots: 'noindex, nofollow',
            showReadingProgress: false,
        }) +
            '\n\n{{< figure src="https://example.com/image.png" alt="Regression image" caption="Rendered figure caption." >}}\n\nRegression article.\n',
    );
    await writeFile(
        path.join(assets, 'layout-test.svg'),
        '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="blue"/></svg>',
    );
    await cp(path.join(root, 'content/posts/2018-06-01-monitoring/featured.png'), path.join(assets, 'layout-test.png'));

    async function build(name, params = {}, extra = {}) {
        const config = path.join(temp, `${name}.json`);
        const destination = path.join(temp, name);
        // Explicit mounts in config.toml replace Hugo's defaults, so the temporary content and assets are mounted here
        // (everything else, including the Mermaid mount, comes from the project's own list).
        const projectMounts = Object.entries({ data: 'data', layouts: 'layouts', static: 'static' }).map(([source, target]) => ({ source, target }));
        const mermaid = {
            source: 'node_modules/mermaid/dist',
            target: 'static/vendor/mermaid',
            files: ['mermaid.esm.min.mjs', 'chunks/mermaid.esm.min/*.mjs'],
        };
        const mounts = [{ source: assets, target: 'assets' }, { source: content, target: 'content' }, ...projectMounts, mermaid];
        await writeFile(config, JSON.stringify({ module: { mounts }, params, ...extra, languages: { ...extra.languages, en: { params } } }));
        const result = await exec(process.env.HUGO ?? 'hugo', ['--config', `config.toml,${config}`, '--destination', destination, '--minify'], {
            cwd: root,
            env: { ...process.env, HUGO_BUILD_SHA: buildSha },
            timeout: 90000,
            maxBuffer: 2 * 1024 * 1024,
        });
        const buildOutput = (result.stdout + result.stderr)
            .replace(/WARN\s+Module "github\.com\/nunocoracao\/blowfish\/v3" is not compatible with this Hugo version:[^\n]*/g, '')
            // shortcut: upstream Blowfish v3.10.0 still reads .Params.description/.Params.summary; remove when fixed upstream.
            .replace(/WARN\s+deprecated: Using \.Params\.(?:description|summary) in template "[^"]*layouts\/partials\/head\.html"[^\n]*/g, '');
        assert.doesNotMatch(buildOutput, /\bWARN\b|\bERROR\b/);
        return destination;
    }

    await t.test('default site emits typed JSON-LD, excludes internal context and preloads its actual WebP avatar', async () => {
        const destination = await build(
            'default',
            { header: { layout: 'floating' } },
            {
                menus: {
                    footer: [{ name: 'About', url: '/about/' }],
                    main: [
                        { name: 'Projects', identifier: 'projects', url: '/posts/' },
                        { name: 'Project detail', parent: 'projects', url: '/posts/layout-regression/' },
                    ],
                },
            },
        );
        const home = await readFile(path.join(destination, 'index.html'), 'utf8');
        const hero = tags(home, 'img').find((tag) => tag.id === 'background-image');
        assert.equal(hero?.loading, 'eager');
        assert.equal(hero?.fetchpriority, 'high');
        const chips = tags(home, 'button').filter((tag) => tag.class?.includes('chat-cta__chip'));
        assert.equal(chips.length, 4);
        assert.ok(chips.every((tag) => tag['data-question']));
        assert.doesNotMatch(home, /<label\b[^>]*role=["']?button/);
        const classicScripts = tags(home, 'script').filter((tag) => tag.src?.startsWith('/js/') && tag.type !== 'module');
        assert.ok(classicScripts.length > 0, 'The page must load its scripts from /js/');
        for (const script of classicScripts) {
            const code = await readFile(path.join(destination, script.src), 'utf8');
            assert.doesNotMatch(
                code,
                /(^|[;}])import[\s{"'*]/,
                `${script.src} loads as a classic script but contains ES module imports; bundle it with js.Build`,
            );
        }
        const menuButtons = tags(home, 'button').filter((tag) => tag['data-menu-toggle']);
        assert.equal(menuButtons.filter((tag) => tag['data-menu-toggle'] === 'mobile-menu-toggle').length, 2);
        assert.ok(menuButtons.every((tag) => tag.type === 'button' && tag['aria-controls'] && tag['aria-expanded'] && !tag.role && !tag.for));
        const submenu = menuButtons.find((tag) => tag['data-menu-toggle'] === 'fullscreen-submenu-projects');
        assert.equal(submenu['aria-expanded'], 'true');
        assert.ok(tags(home, 'div').some((tag) => tag.id === submenu['aria-controls']));
        assert.match(home, /aria-label=["']?Close Chat["']?[^>]*title=["']?Close Chat/);
        assert.match(home, /Answer \+ rewrite: glm-4.7-flash/);
        assert.match(home, /Answer: @cf\/zai-org\/glm-4.7-flash; rewrite: @cf\/zai-org\/glm-4.7-flash/);
        assert.match(home, /Embed: bge-base-en-v1.5/);
        assert.match(home, /768d/);
        assert.match(home, /fixed inset-x-0 top-3 z-100/);
        assert.match(home, /backdrop-blur-xl/);
        assert.ok(tags(home, 'img').some((tag) => tag.class?.includes('group-hover:scale-[1.03]')));
        for (const file of ['index.html', 'posts/layout-regression/index.html']) {
            const html = await readFile(path.join(destination, file), 'utf8');
            for (const attribute of [{ property: 'og:image' }, { name: 'twitter:image' }]) {
                const images = tags(html, 'meta').filter((tag) => Object.entries(attribute).every(([key, value]) => tag[key] === value));
                assert.equal(images.length, 1, `${file} must emit one social image per platform`);
                assert.equal(images[0].content, 'https://samsongama.com/samson.webp');
            }
        }
        const featuredArticle = await readFile(path.join(destination, 'posts/ai-full-stack/index.html'), 'utf8');
        assert.ok(tags(featuredArticle, 'meta').some((tag) => tag.property === 'og:image' && tag.content !== 'https://samsongama.com/samson.webp'));
        const footer = home.match(/<footer\b[^>]*id=["']?site-footer[^>]*>(.*?)<\/footer>/s)?.[1];
        assert.ok(footer, 'Site footer must render');
        assert.ok(
            tags(footer, 'a').some(
                (tag) =>
                    tag.href === `https://github.com/sgama/sg/commit/${buildSha}` && tag['aria-label'] === `Build commit ${buildSha.slice(0, 6)}`,
            ),
            'Footer must link to the supplied build revision',
        );
        assert.ok(
            tags(footer, 'a').some((tag) => tag.href === '/privacy/'),
            'Published privacy page must render a public footer link',
        );
        assert.match(footer, />012345<\/a>/);
        assert.ok(tags(footer, 'nav').some((tag) => tag['aria-label'] === 'Footer menu'));
        assert.equal([...home.matchAll(/<h2\b[^>]*>Recent<\/h2>/g)].length, 1, 'Homepage must render recent articles exactly once');
        const person = schema(home).find((node) => node['@type'] === 'Person');
        assert.ok(Array.isArray(person.sameAs));
        assert.ok(person.sameAs.every((url) => typeof url === 'string' && URL.canParse(url)));
        for (const file of await glob('**/*.html', { cwd: destination })) {
            for (const node of schema(await readFile(path.join(destination, file), 'utf8'))) {
                if (['Article', 'BlogPosting'].includes(node['@type'])) {
                    assert.equal(typeof node.wordCount, 'number', file);
                    if (node.copyrightYear) assert.equal(typeof node.copyrightYear, 'number', file);
                    if (node.keywords) assert.ok(Array.isArray(node.keywords), file);
                }
            }
        }
        const articleHtml = await readFile(path.join(destination, 'posts/layout-regression/index.html'), 'utf8');
        const articleRobots = tags(articleHtml, 'meta').filter((tag) => tag.name === 'robots');
        assert.equal(articleRobots.length, 1, 'Page-level robots must override site-level without duplicate tags');
        assert.equal(articleRobots[0].content, 'noindex, nofollow');
        const homeRobots = tags(home, 'meta').filter((tag) => tag.name === 'robots');
        assert.equal(homeRobots.length, 1, 'Homepage must emit one robots meta tag');
        assert.equal(schema(articleHtml)[0].headline, title);
        assert.equal(schema(articleHtml)[0].wordCount, 5);
        const llms = await readFile(path.join(destination, 'llms.txt'), 'utf8');
        for (const page of ['about', 'resume', 'contact']) assert.ok(llms.includes(`https://samsongama.com/${page}/`));
        assert.match(llms, /## Technical Blog Posts\n- \[/);
        assert.match(llms, /## Skills \/ Tags Snapshot\n\S/);
        assert.match(llms, /llms-full\.txt/);
        assert.match(llms, /sitemap\.xml/);
        assert.match(llms, /cite the canonical page/i);
        assert.match(llms, /don't infer/i);
        assert.doesNotMatch(llms, /\/api\/chat/);
        assert.doesNotMatch(llms, /Internal Knowledge|No context found|\/_context\/|FILL IN|## Recent Posts-/);
        assert.ok(Buffer.byteLength(llms, 'utf8') <= 4096, `llms.txt must stay <= 4096 bytes (got ${Buffer.byteLength(llms, 'utf8')})`);
        assert.match(llms, /## For Hiring Teams & Recruiting Agents/);
        assert.match(llms, /## Agent Discovery & APIs/);
        assert.match(llms, /\/\.well-known\/api-catalog/);
        assert.match(llms, /\/knowledge\/profile\.json/);
        const knowledgeFiles = ['index.json', 'profile.json', 'projects.json', 'posts.json'];
        for (const file of knowledgeFiles) {
            const raw = await readFile(path.join(destination, 'knowledge', file), 'utf8');
            const parsed = JSON.parse(raw);
            assert.equal(parsed.schema_version, '1.0', `knowledge/${file} must declare schema_version 1.0`);
            assert.doesNotMatch(raw, /\/_context\/|FILL IN|layout-regression-draft/, `knowledge/${file} must exclude internal/draft content`);
        }
        const knowledgeProjects = JSON.parse(await readFile(path.join(destination, 'knowledge/projects.json'), 'utf8'));
        assert.equal(knowledgeProjects.count, knowledgeProjects.items.length);
        const knowledgePosts = JSON.parse(await readFile(path.join(destination, 'knowledge/posts.json'), 'utf8'));
        assert.equal(knowledgePosts.count, knowledgePosts.items.length);
        assert.ok(knowledgePosts.items.some((item) => item.slug === 'layout-regression'));
        const knowledgeProfile = JSON.parse(await readFile(path.join(destination, 'knowledge/profile.json'), 'utf8'));
        assert.ok(Array.isArray(knowledgeProfile.experience) && knowledgeProfile.experience.length > 0);
        assert.ok(Array.isArray(knowledgeProfile.proof_points) && knowledgeProfile.proof_points.length > 0);
        assert.ok(knowledgeProfile.contact?.linkedin && knowledgeProfile.contact?.github);
        const apiCatalog = JSON.parse(await readFile(path.join(destination, '.well-known/api-catalog'), 'utf8'));
        assert.ok(Array.isArray(apiCatalog.linkset) && apiCatalog.linkset.length >= 2);
        assert.ok(apiCatalog.linkset.every((entry) => typeof entry.anchor === 'string' && Array.isArray(entry['service-desc'])));
        const serverCard = JSON.parse(await readFile(path.join(destination, '.well-known/mcp/server-card.json'), 'utf8'));
        assert.equal(serverCard.server?.protocol_version, '2026-07-28');
        const openapi = JSON.parse(await readFile(path.join(destination, 'openapi.json'), 'utf8'));
        assert.equal(openapi.openapi, '3.1.0');
        assert.ok(openapi.paths?.['/api/v1/guestbook'] && openapi.paths?.['/api/v1/search']);
        const llmsFull = await readFile(path.join(destination, 'llms-full.txt'), 'utf8');
        assert.match(llmsFull, /Rendered figure caption\./);
        assert.doesNotMatch(llmsFull, /\{\{< figure src="https:\/\/example\.com\/image\.png"/);
        const robots = await readFile(path.join(destination, 'robots.txt'), 'utf8');
        const groups = robots.trim().split(/\n\s*\n/);
        for (const agent of ['GPTBot', 'ClaudeBot', 'Claude-SearchBot', 'PerplexityBot', 'Google-Extended', 'CCBot']) {
            const group = groups.find((value) => value.split('\n').includes(`User-agent: ${agent}`));
            assert.match(group ?? '', /Disallow: \/api\//, `${agent} must not crawl API endpoints`);
            assert.match(group ?? '', /Content-Signal:/, `${agent} group must include Content-Signal`);
        }
        const wildcardGroup = groups.find((value) => value.split('\n').includes('User-agent: *'));
        assert.match(wildcardGroup ?? '', /Disallow: \/api\//);
        assert.match(wildcardGroup ?? '', /Content-Signal:/);
        assert.ok(!(await glob('_context/**/*.html', { cwd: destination })).length);
        assertImagePreloads(home);
        const avatar = tags(home, 'img').find((tag) => tag.class?.includes('intro__avatar'));
        assert.equal(avatar.src, '/samson.webp');
        assert.ok(tags(home, 'link').some((tag) => tag.href === avatar.src && tag.as === 'image' && tag.type === 'image/webp'));
        assert.ok(tags(home, 'link').some((tag) => tag.rel === 'describedby' && tag.href === '/llms.txt'));
        assert.ok(tags(home, 'link').some((tag) => tag.rel === 'api-catalog' && tag.href === '/.well-known/api-catalog'));
        assert.ok(
            tags(home, 'link').some((tag) => tag.rel === 'alternate' && tag.type === 'application/json' && tag.href === '/knowledge/profile.json'),
        );
        assert.ok(tags(home, 'script').some((tag) => tag.src?.includes('/a11y.') && tag.integrity));
        assert.doesNotMatch(home, /src=["']?[^ >]*appearance/);
    });

    await t.test('PNG picture variants and preload targets agree; head settings respect page overrides', async () => {
        const destination = await build(
            'processed',
            {
                author: { image: 'layout-test.png' },
                homepage: { homepageImage: 'layout-test.png' },
                article: { showReadingProgress: true },
                seo: { metaDescriptionOrder: ['description', 'summary', 'site'] },
                enableStructuredBreadcrumbs: true,
                disableImageZoom: false,
                languageRedirect: { enabled: true },
                advertisement: { adsense: 'ca-pub-layout-test' },
            },
            { languages: { fr: { locale: 'fr', label: 'French', weight: 2 } } },
        );
        const home = await readFile(path.join(destination, 'index.html'), 'utf8');
        assertImagePreloads(home);
        assert.equal(tags(home, 'link').filter((tag) => tag.as === 'image' && tag.type === 'image/avif').length, 2);
        assert.match(home, /BlowfishLanguageRedirectConfig/);
        assert.match(home, /language-redirect\./);
        assert.doesNotMatch(home, /google-adsense-account|ca-pub-layout-test|adsbygoogle/);
        assert.ok(tags(home, 'script').some((tag) => tag.src?.includes('/medium-zoom.') && tag.integrity));
        const article = await readFile(path.join(destination, 'posts/layout-regression/index.html'), 'utf8');
        assert.doesNotMatch(article, /src=["']?[^ >]*reading-progress/);
        assert.match(article, /name=description content="Description preferred"/);
        const breadcrumbs = schema(article).find((node) => node['@type'] === 'BreadcrumbList');
        assert.equal(breadcrumbs.itemListElement.at(-1).name, title);
        assert.equal(breadcrumbs.itemListElement.at(-1).position, breadcrumbs.itemListElement.length);
        const regular = await readFile(path.join(destination, 'posts/ai-full-stack/index.html'), 'utf8');
        assert.match(regular, /reading-progress\./);
    });

    await t.test('disabled optimization keeps original images in rendering and preloads', async () => {
        const destination = await build('unoptimized', {
            disableImageOptimization: true,
            author: { image: 'layout-test.png' },
            homepage: { homepageImage: 'layout-test.png' },
        });
        const home = await readFile(path.join(destination, 'index.html'), 'utf8');
        assertImagePreloads(home);
        assert.ok(tags(home, 'img').filter((tag) => tag.src === '/layout-test.png').length >= 2, JSON.stringify(tags(home, 'img')));
        assert.ok(
            tags(home, 'link')
                .filter((tag) => tag.as === 'image')
                .every((tag) => tag.type === 'image/png'),
        );
    });

    await t.test('SVG images and URL-only backgrounds do not enter the raster pipeline', async () => {
        const destination = await build('hotlink', {
            author: { image: 'layout-test.svg' },
            defaultBackgroundImage: 'https://example.com/background.webp',
            hotlinkFeatureImage: true,
        });
        const home = await readFile(path.join(destination, 'index.html'), 'utf8');
        assertImagePreloads(home);
        assert.ok(
            tags(home, 'img').some((tag) => tag.id === 'background-image' && tag.src === 'https://example.com/background.webp'),
            JSON.stringify(tags(home, 'img')),
        );
        assert.ok(tags(home, 'link').some((tag) => tag.as === 'image' && tag.href === '/layout-test.svg' && tag.type === 'image/svg+xml'));
    });

    await t.test('the build links the lazy chat libraries and emits every Mermaid chunk the entry loads', async () => {
        const destination = await build('libraries');
        const widget = tags(await readFile(path.join(destination, 'index.html'), 'utf8'), 'ai-chat-widget')[0];
        assert.match(widget['data-markdown-src'], /^\/js\/chat-markdown\.min\.[a-f0-9]+\.js$/);
        const markdownSource = await readFile(path.join(destination, widget['data-markdown-src']), 'utf8');
        assert.ok(markdownSource.length > 1000, 'Markdown bundle must be emitted');
        // The widget imports it by URL, so it must be an ES module exporting both libraries (an IIFE exports nothing).
        const markdown = await import(`data:text/javascript;base64,${Buffer.from(markdownSource).toString('base64')}`);
        assert.equal(typeof markdown.marked.parse, 'function');
        assert.ok('DOMPurify' in markdown);
        assert.equal(widget['data-mermaid-src'], '/vendor/mermaid/mermaid.esm.min.mjs');
        const entry = await readFile(path.join(destination, widget['data-mermaid-src']), 'utf8');
        const chunks = [...new Set(entry.match(/\.\/chunks\/mermaid\.esm\.min\/[\w.-]+\.mjs/g))];
        assert.ok(chunks.length > 0, 'The entry must load chunks');
        for (const chunk of chunks) await readFile(path.join(destination, 'vendor/mermaid', chunk));
    });
});
