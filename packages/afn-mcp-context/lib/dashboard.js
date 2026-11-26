import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { afnPath } from './paths.js';
import { activeProjects, activeRelationships, normalizeProjectsConfig } from './projects-policy.js';
import { loadCerebro } from './cerebro.js';
import { readMemoryMarkdown } from './memory.js';
import { redactSecrets } from './redact.js';
import { listDiagramIrs } from './diagram-store.js';
import { loadAgentAssets } from './agent-assets.js';
import { irToMermaid } from './diagram-ir.js';
import { loadWorkspaceFlow, buildLayersMermaid, buildEndpointsMermaid, buildE2eMermaid, workspaceFlowMarkdown } from './workspace-flow.js';
import { filterNotesByQuery, filterNotesForView, listNoteGroups, listTaskNotes } from './task-notes.js';
import { workbenchNavButtons, workbenchSections, workbenchScript } from './dashboard-workbench.js';
import { compareCss, compareScript, compareSection } from './dashboard-compare-ui.js';
import { textEditorCss, textEditorHtml, textEditorScript, textEditorSection } from './dashboard-text-editor.js';
import { skillsCss, skillsNavButton, skillsScript, skillsSection } from './dashboard-skills-ui.js';
import { extractCss, extractNavButton, extractScript, extractSection } from './dashboard-extract-ui.js';
import { projectBarHtml, projectBarScript, projectBarCss, mapPickerHtml, mapPickerScript } from './dashboard-project-ui.js';
import { FLOW_GENERATOR_VERSION } from './version.js';

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function esc(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function inlineMd(s) {
  return esc(s)
    .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (full, alt, href) => {
      if (/^(https?:|data:)/i.test(href)) return `<img alt="${alt}" src="${href}">`;
      return `<img alt="${alt}" data-note-src="${href}">`;
    })
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (full, label, href) => {
      if (/^(https?:|javascript:|data:)/i.test(href)) return full;
      return `<a href="${href}">${label}</a>`;
    })
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>');
}

const SQL_KW = new Set('select from where and or not in exists join left right inner outer full cross on group by order having insert update delete into values exec execute declare set as top distinct case when then else end union all with nolock begin commit rollback create alter drop table procedure function view index null is like between asc desc offset fetch next rows only apply over partition go use if while return output try catch throw merge using matched pivot'.split(' '));
const PY_KW = new Set('false none true and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield'.split(' '));

function spanTok(cls, text) {
  return `<span class="${cls}">${esc(text)}</span>`;
}

function paintTokens(src, re, classify) {
  let out = '';
  let last = 0;
  re.lastIndex = 0;
  let m = re.exec(src);
  while (m) {
    out += esc(src.slice(last, m.index));
    out += classify(m);
    last = m.index + m[0].length;
    if (m[0].length === 0) re.lastIndex += 1;
    m = re.exec(src);
  }
  out += esc(src.slice(last));
  return out;
}

function paintSql(src) {
  return paintTokens(src, /(--[^\n]*)|(\/\*[\s\S]*?\*\/)|('(?:''|[^'])*')|(\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_][\w]*\b)/g, (m) => {
    if (m[1] || m[2]) return spanTok('tok-cmt', m[0]);
    if (m[3]) return spanTok('tok-str', m[0]);
    if (m[4]) return spanTok('tok-num', m[0]);
    if (m[5] && SQL_KW.has(m[5].toLowerCase())) return spanTok('tok-kw', m[5]);
    return esc(m[0]);
  });
}

function paintPython(src) {
  return paintTokens(src, /(#[^\n]*)|('''[\s\S]*?'''|"""[\s\S]*?""")|('(?:\\'|[^'])*'|"(?:\\"|[^"])*")|(\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_][\w]*\b)/g, (m) => {
    if (m[1]) return spanTok('tok-cmt', m[0]);
    if (m[2] || m[3]) return spanTok('tok-str', m[0]);
    if (m[4]) return spanTok('tok-num', m[0]);
    if (m[5] && PY_KW.has(m[5].toLowerCase())) return spanTok('tok-kw', m[5]);
    return esc(m[0]);
  });
}

function paintCode(src, lang) {
  const kind = String(lang || '').toLowerCase();
  if (kind === 'sql' || kind === 'tsql' || kind === 'mysql' || kind === 'pgsql' || kind === 'postgres') return paintSql(src);
  if (kind === 'python' || kind === 'py') return paintPython(src);
  return esc(src);
}

function fenceOpen(line) {
  const m = String(line).match(/^([ \t]*)(`{3,}|~{3,})[ \t]*([^ \t`]*)/);
  if (!m) return null;
  const lang = m[3].replace(/^[.{]+|[}.]+$/g, '').toLowerCase();
  return { indent: m[1], marker: m[2][0], lang };
}

function fenceClose(line, marker) {
  return new RegExp(`^[ \\t]*\\${marker}{3,}[ \\t]*$`).test(line);
}

function codeBlockHtml(body, lang) {
  const label = lang ? `<span class="md-lang">${esc(lang)}</span>` : '';
  return `<pre class="md-pre">${label}<code>${paintCode(body, lang)}</code></pre>`;
}

function tableHtml(rows) {
  const parsed = rows
    .filter((r) => !/^\s*\|[\s:|-]+\|/.test(r))
    .map((r) => r.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((c) => c.trim()));
  if (!parsed.length) return '';
  const head = parsed[0];
  const body = parsed.slice(1);
  return `<div class="table-wrap"><table class="doc-table"><thead><tr>${head.map((c) => `<th>${inlineMd(c)}</th>`).join('')}</tr></thead><tbody>${body.map((r) => `<tr>${r.map((c) => `<td>${inlineMd(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}

/** Markdown del README AFN → HTML (sin dependencias). */
export function mdToHtml(md) {
  const lines = String(md || '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^\s*<!--/.test(line)) {
      i += 1;
      continue;
    }
    const fence = fenceOpen(line);
    if (fence) {
      const buf = [];
      i += 1;
      while (i < lines.length && !fenceClose(lines[i], fence.marker)) {
        const raw = lines[i].startsWith(fence.indent) ? lines[i].slice(fence.indent.length) : lines[i];
        buf.push(raw);
        i += 1;
      }
      if (i < lines.length) i += 1;
      out.push(codeBlockHtml(buf.join('\n'), fence.lang));
      continue;
    }
    if (/^>\s?/.test(line)) {
      const bits = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        bits.push(inlineMd(lines[i].replace(/^>\s?/, '')));
        i += 1;
      }
      out.push(`<blockquote><p>${bits.join('<br>')}</p></blockquote>`);
      continue;
    }
    if (/^(-{3,}|\*{3,})$/.test(line.trim())) {
      out.push('<hr>');
      i += 1;
      continue;
    }
    if (/^\s*\|/.test(line) && lines[i + 1] && /[-|]{3,}/.test(lines[i + 1])) {
      const rows = [];
      while (i < lines.length && /^\s*\|/.test(lines[i])) {
        rows.push(lines[i]);
        i += 1;
      }
      out.push(tableHtml(rows));
      continue;
    }
    if (/^#### /.test(line)) {
      out.push(`<h3>${inlineMd(line.slice(5))}</h3>`);
      i += 1;
      continue;
    }
    if (/^### /.test(line)) {
      out.push(`<h3>${inlineMd(line.slice(4))}</h3>`);
      i += 1;
      continue;
    }
    if (/^## /.test(line)) {
      out.push(`<h2>${inlineMd(line.slice(3))}</h2>`);
      i += 1;
      continue;
    }
    if (/^# /.test(line)) {
      out.push(`<h1>${inlineMd(line.slice(2))}</h1>`);
      i += 1;
      continue;
    }
    if (/^[-*] /.test(line)) {
      out.push('<ul>');
      while (i < lines.length && /^[-*] /.test(lines[i])) {
        out.push(`<li>${inlineMd(lines[i].replace(/^[-*] /, ''))}</li>`);
        i += 1;
      }
      out.push('</ul>');
      continue;
    }
    if (/^\d+\.\s/.test(line)) {
      out.push('<ol>');
      while (i < lines.length && /^\d+\.\s/.test(lines[i])) {
        out.push(`<li>${inlineMd(lines[i].replace(/^\d+\.\s/, ''))}</li>`);
        i += 1;
      }
      out.push('</ol>');
      continue;
    }
    if (!line.trim()) {
      i += 1;
      continue;
    }
    out.push(`<p>${inlineMd(line)}</p>`);
    i += 1;
  }
  return out.join('\n') || '<p class="muted">Todavía no hay README. Pedí regenerar la arquitectura.</p>';
}

/** Notas listas para la pestaña: markdown + HTML, cualquier carpeta bajo `.afn/notes`. */
export function dashboardNotes(root) {
  return listTaskNotes(root, { includeBody: true }).map((n) => ({
    slug: n.slug,
    title: n.title,
    group: n.group || '',
    status: n.status,
    updatedAt: n.updatedAt,
    rel: n.rel || '',
    docs: (n.docs || []).map((d) => {
      const kind = d.kind === 'html' || d.kind === 'pdf' || d.kind === 'file' || d.kind === 'image' || d.kind === 'text' || d.kind === 'script' ? d.kind : 'markdown';
      const text = kind === 'html' || kind === 'markdown' || kind === 'text' || kind === 'script' ? (d.markdown || '') : '';
      return {
        name: d.name,
        title: d.title,
        kind,
        file: d.file || '',
        markdown: text,
        html: kind === 'markdown' ? mdToHtml(text) : '',
      };
    }),
  }));
}

function flowMermaid(projects, rels, flow) {
  if (flow) return buildEndpointsMermaid(flow);
  const ir = {
    nodes: projects.map((p) => ({
      id: p.name,
      label: [p.name, p.port && `:${p.port}`, p.framework, p.prefix].filter(Boolean).join(' '),
    })),
    edges: rels.map((r) => ({ from: r.from, to: r.to, label: r.via || r.endpoint || r.type || '' })),
  };
  return irToMermaid(ir);
}

function collectDashboard(root) {
  const pj = readJson(afnPath(root, 'projects.json'));
  const cfg = normalizeProjectsConfig(pj || {});
  const projects = activeProjects(cfg);
  const rels = activeRelationships(cfg);
  const cerebro = loadCerebro(root);
  const ctx = readJson(afnPath(root, 'context.json'));
  const assetsPack = loadAgentAssets(root);
  const flow = loadWorkspaceFlow(root);
  const flowMd = readText(path.join(root, 'ARQUITECTURA.md'))
    || readText(afnPath(root, 'ARQUITECTURA.md'))
    || readText(afnPath(root, 'diagrams', 'arquitectura.md'))
    || readText(afnPath(root, 'diagrams', 'workspace-flow.md'))
    || (flow ? workspaceFlowMarkdown(flow) : '');
  return {
    root,
    projects,
    rels,
    ignorePaths: cfg.ignorePaths || [],
    cerebro,
    memoryMd: readMemoryMarkdown(root),
    diagrams: listDiagramIrs(root),
    assets: Array.isArray(assetsPack.assets) ? assetsPack.assets : [],
    contextSafe: ctx && typeof ctx === 'object' ? redactSecrets(ctx) : null,
    flow,
    flowMd,
    datosMd: readText(afnPath(root, 'diagrams', 'datos.md')),
    dbOrigins: (() => {
      const pack = readJson(afnPath(root, 'db-connections.json'));
      const list = Array.isArray(pack?.connections) ? pack.connections : Array.isArray(pack) ? pack : [];
      return list
        .filter((c) => c && (c.id || c.name || c.connectionName))
        .map((c) => ({
          id: String(c.id || '').slice(0, 80),
          name: String(c.name || c.connectionName || '').slice(0, 80),
          engine: String(c.engine || c.dbEngine || '').slice(0, 40),
          host: String(c.host || c.server || '').slice(0, 80),
          database: String(c.database || '').slice(0, 80),
          project: String(c.project || '').slice(0, 80),
        }));
    })(),
    notes: dashboardNotes(root),
  };
}

function noteFilesLabel(n) {
  const names = (n.docs || []).map((d) => String(d.name || d.title || '')).filter(Boolean);
  if (!names.length) return 'Sin archivos';
  const shown = names.slice(0, 4);
  const more = names.length > shown.length ? ` · +${names.length - shown.length}` : '';
  return `${names.length} ${names.length === 1 ? 'archivo' : 'archivos'} · ${shown.join(' · ')}${more}`;
}

function noteExcerpt(n) {
  const docs = n.docs || [];
  const doc = docs.find((d) => /readme/i.test(String(d.name || '')))
    || docs.find((d) => d.kind === 'markdown' && d.markdown)
    || docs[0];
  const raw = String(doc?.markdown || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*]\([^)]*\)/g, ' ')
    .replace(/[#>*_`~|[\]()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!raw) return '';
  return raw.length > 180 ? `${raw.slice(0, 177)}…` : raw;
}

function kindLabel(kind) {
  const map = {
    'kiro-steering': 'Kiro steering',
    'kiro-skill': 'Kiro skill',
    'afn-skill': 'Skill AFN',
    'afn-prompt': 'Prompt AFN',
    'copilot-instructions': 'Copilot',
    'copilot-prompt': 'Copilot prompt',
    'copilot-skill': 'Copilot skill',
    'cursor-rule': 'Cursor',
    agents: 'AGENTS.md',
    claude: 'CLAUDE.md',
  };
  return map[kind] || kind;
}

function buildHtml(data, opts = {}) {
  const { root, projects, rels, cerebro, memoryMd, diagrams, ignorePaths, contextSafe, assets, flow, flowMd, datosMd = '', notes = [], dbOrigins = [] } = data;
  const obs = [...(cerebro.observations || [])].slice(-10).reverse();
  const sess = [...(cerebro.sessions || [])].slice(-6).reverse();
  const lastSess = sess[0];
  const verified = flow?.llmReviewed === true;
  const payload = JSON.stringify(
    diagrams.map((d) => ({
      slug: d.slug,
      title: d.title,
      type: d.type,
      file: d.file,
      mermaid: d.mermaid,
      markdown: d.markdown || '',
      nodes: d.nodes,
      edges: d.edges,
    })),
  );
  const noteGroupNames = listNoteGroups(root);
  const ungroupedCount = notes.filter((n) => !n.group).length;
  const notesPayload = JSON.stringify(notes);
  const noteGroupsPayload = JSON.stringify(noteGroupNames);
  const statusLabel = (s) => ({ draft: 'Borrador', listo: 'Listo', aprobado: 'Aprobado' }[s] || s);
  const listed = flow?.projects || projects;
  const portRows = listed
    .map((p) => {
      const port = p.port ? `:${p.port}` : '—';
      const src = p.portSource || (p.port ? 'sin fuente' : 'sin evidencia');
      return `<tr data-q="${esc([p.name, p.port, p.portSource, p.framework, p.path].filter(Boolean).join(' '))}"><td><strong>${esc(p.name)}</strong></td><td>${esc(port)}</td><td class="muted">${esc(src)}</td><td class="muted">${esc(p.framework || p.role || '')}</td></tr>`;
    })
    .join('');

  const projCards = listed
    .map((p) => {
      const bits = [p.role, p.framework, p.db, p.prefix, p.port && `:${p.port}`].filter(Boolean).join(' · ');
      const skills = (p.skills || []).slice(0, 3).join(', ');
      const evid = p.portSource ? `evidencia ${p.portSource}` : p.port ? 'puerto' : 'sin puerto';
      return `<button type="button" class="tile" data-go="mapa" data-q="${esc([p.name, p.path, p.role, p.framework, p.db, p.prefix, p.layer, p.type, p.portSource, ...(p.skills || [])].filter(Boolean).join(' '))}"><span class="k">${esc(p.layer || p.type)}</span><strong>${esc(p.name)}</strong><span class="muted">${esc(bits)}</span><span class="muted">${esc(evid)}</span>${skills ? `<span class="muted">${esc(skills)}</span>` : ''}<code>${esc(p.path || '')}</code></button>`;
    })
    .join('');

  const diagramCards = diagrams.length
    ? diagrams
        .map(
          (d) =>
            `<button type="button" class="diagram-card" data-open="${esc(d.slug)}" data-q="${esc(`${d.title} ${d.type} ${d.slug}`)}" aria-label="Ampliar diagrama ${esc(d.title)}">
              <span class="k">${esc(d.type)}</span>
              <strong>${esc(d.title)}</strong>
              <span class="muted">${d.nodes} componentes · ${d.edges} enlaces</span>
              <span class="cta">Ampliar a pantalla completa →</span>
            </button>`,
        )
        .join('')
    : `<div class="empty">Aún no hay diagramas. El README de arquitectura está en la pestaña Arquitectura.</div>`;

  const noteCards = notes.length
    ? notes
        .map(
          (n) =>
            `<article class="tile note-card" data-q="${esc([n.title, n.group, n.slug, n.rel, n.status, ...(n.docs || []).map((d) => `${d.title} ${d.name}`)].join(' '))}">
              <button type="button" class="note-open" data-note-task="${esc(n.slug)}">
                <div class="note-card-top"><span class="note-pill">${esc(statusLabel(n.status))}</span>${n.group ? `<span class="note-pill group">${esc(n.group)}</span>` : '<span class="note-pill quiet">Sin grupo</span>'}</div>
                <strong>${esc(n.title)}</strong>
                ${noteExcerpt(n) ? `<span class="note-excerpt">${esc(noteExcerpt(n))}</span>` : ''}
                <span class="muted">${esc(noteFilesLabel(n))}</span>
                <code>${esc(n.rel || n.slug)}</code>
              </button>
              <div class="note-card-edit">
                <label class="note-title-field">Editar título<input data-note-title-input readonly value="${esc(n.title)}" maxlength="160" aria-label="Título de la nota. Clic para verlo y editarlo completo."/></label>
                <div class="note-card-row">
                  <label>Grupo<input data-note-group-input list="note-group-list" value="${esc(n.group || '')}" maxlength="40" placeholder="Sin grupo" aria-label="Grupo de la nota"/></label>
                  <button type="button" class="btn" data-note-title-save="${esc(n.slug)}">Guardar</button>
                </div>
              </div>
            </article>`,
        )
        .join('')
    : `<div class="empty">No hay notas en <code>.afn/notes/</code>. Creá una carpeta en <code>.afn/notes/tareas/</code> y un <code>README.md</code> adentro (también en una subcarpeta). Esta pestaña las muestra en HTML.</div>`;

  const assetRows = assets.length
    ? assets
        .map(
          (a) =>
            `<tr data-q="${esc(`${a.kind} ${a.title} ${a.project || ''} ${a.rel || ''}`)}"><td><span class="tag">${esc(kindLabel(a.kind))}</span></td><td>${esc(a.title)}</td><td>${esc(a.project || 'workspace')}</td><td class="muted">${esc(a.rel)}</td></tr>`,
        )
        .join('')
    : '<tr><td colspan="4" class="muted">No encontré steering/skills/Copilot. El bootstrap las asocia si existen en el repo o en ~/.kiro/steering.</td></tr>';

  const sessHtml = sess.length
    ? sess
        .map(
          (s) =>
            `<li data-q="${esc(`${s.goal || ''} ${s.summary || ''} ${s.done || ''}`)}"><strong>${esc(s.goal || s.id)}</strong><p class="muted">${esc(s.summary || s.done || 'en curso')}</p><time>${esc(String(s.startedAt || '').slice(0, 16))}</time></li>`,
        )
        .join('')
    : '<li class="muted">Todavía no hay sesiones. El hook SessionStart o <code>afn_session_start</code> las crea.</li>';

  const obsHtml = obs.length
    ? obs
        .map(
          (o) =>
            `<li data-q="${esc(`${o.type} ${o.title || ''} ${o.text || ''}`)}"><span class="tag">${esc(o.type)}</span> <strong>${esc(o.title || 'hecho')}</strong><p class="muted">${esc(String(o.text || '').slice(0, 220))}</p></li>`,
        )
        .join('')
    : '<li class="muted">El cerebro está vacío. Pedile al agente que recuerde una decisión con <code>afn_mem_save</code>.</li>';

  const wsName = path.basename(root || '') || 'workspace';
  const readmeHtml = mdToHtml(flowMd);
  const hasReadme = Boolean(String(flowMd || '').trim());
  const hasDatos = Boolean(String(datosMd || '').trim());
  const originsHtml = dbOrigins.length
    ? `<div class="table-wrap"><table class="doc-table"><thead><tr><th>Id</th><th>Nombre</th><th>Motor</th><th>Host</th><th>Base</th><th>Repo</th></tr></thead><tbody>${dbOrigins
        .map(
          (o) =>
            `<tr><td><code>${esc(o.id)}</code></td><td>${esc(o.name)}</td><td>${esc(o.engine)}</td><td>${esc(o.host)}</td><td>${esc(o.database)}</td><td>${esc(o.project)}</td></tr>`,
        )
        .join('')}</tbody></table></div>`
    : '';
  const datosHtml = hasDatos
    ? mdToHtml(datosMd)
    : '<p class="muted">El init arma el catálogo en <code>.afn/db-connections.json</code> (puede haber varios orígenes: un repo, un compose, un env). <code>db-connection.json</code> es solo la sesión activa. Kiro consulta con la tool <code>afn_sql</code> del MCP afn-context. Esta pestaña SQL es para la persona (no hace falta npx data-agent).</p>';

  return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>AFN · ${esc(wsName)}</title>
${opts.api?.token ? `<script>window.AFN_API={token:${JSON.stringify(opts.api.token)},base:location.origin};</script>` : '<script>window.AFN_API=null;</script>'}
<script type="module">
  import mermaid from "https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs";
  mermaid.initialize({
    startOnLoad: false,
    theme: "dark",
    securityLevel: "strict",
    flowchart: { useMaxWidth: false, htmlLabels: true, curve: "basis", padding: 18, nodeSpacing: 56, rankSpacing: 72 },
    sequence: { useMaxWidth: false, mirrorActors: false },
  });
  const diagrams = JSON.parse(document.getElementById("diagrams-data").textContent);
  const bySlug = Object.fromEntries(diagrams.map((d) => [d.slug, d]));
  let notes = JSON.parse(document.getElementById("notes-data")?.textContent || "[]");
  const notesBy = Object.fromEntries(notes.map((n) => [n.slug, n]));
  let noteGroups = JSON.parse(document.getElementById("note-groups-data")?.textContent || "[]");
  let noteGroupFilter = "*";
  const filterNotesByQuery = ${filterNotesByQuery.toString()};
  const filterNotesForView = ${filterNotesForView.toString()};
  function noteEsc(s) {
    return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  function noteDec(s) {
    try { return decodeURIComponent(s); } catch (err) { return s; }
  }
  function parseNoteHash(h) {
    const raw = String(h || "").replace(/^#/, "");
    if (!raw.startsWith("n-")) return { slug: "", file: "" };
    const rest = raw.slice(2);
    const i = rest.indexOf("/");
    return {
      slug: noteDec(i < 0 ? rest : rest.slice(0, i)),
      file: i < 0 ? "" : rest.slice(i + 1).split("/").map(noteDec).join("/"),
    };
  }
  function noteHash(slug, file) {
    const head = "n-" + encodeURIComponent(slug || "");
    if (!file) return head;
    return head + "/" + String(file).split("/").map(encodeURIComponent).join("/");
  }
  function noteStatus(s) {
    return s === "aprobado" ? "Aprobado" : s === "listo" ? "Listo" : "Borrador";
  }
  function noteKindLabel(kind) {
    if (kind === "html") return "HTML";
    if (kind === "pdf") return "PDF";
    if (kind === "image") return "Imagen";
    if (kind === "text") return "Texto";
    if (kind === "script") return "Script";
    if (kind === "file") return "Archivo";
    return "Markdown";
  }
  function noteBaseName(name) {
    return String(name || "").split("/").pop() || "archivo";
  }
  function noteFilesLine(n) {
    const names = (n.docs || []).map((d) => String(d.name || noteBaseName(d.title)));
    if (!names.length) return "Sin archivos";
    const shown = names.slice(0, 4);
    const more = names.length > shown.length ? " · +" + (names.length - shown.length) : "";
    return names.length + (names.length === 1 ? " archivo · " : " archivos · ") + shown.join(" · ") + more;
  }
  let noteViewGen = 0;
  let noteViewBlobs = [];
  let notePreviewBlobs = [];
  function dropBlobs(list) {
    list.forEach((u) => URL.revokeObjectURL(u));
    list.length = 0;
  }
  function fetchNoteUrl(filePath, list) {
    const gen = noteViewGen;
    if (!filePath || !window.AFN_API || !window.AFN_API.token) return Promise.resolve("");
    return fetch((window.AFN_API.base || "") + "/api/notes/file?path=" + encodeURIComponent(filePath), {
      headers: { "x-afn-token": window.AFN_API.token },
    }).then((r) => { if (!r.ok) throw new Error("file"); return r.blob(); }).then((blob) => {
      if (gen !== noteViewGen) return "";
      const url = URL.createObjectURL(blob);
      list.push(url);
      return url;
    }).catch(() => "");
  }
  function noteDir(filePath) {
    const p = String(filePath || "").replace(/\\\\/g, "/");
    const i = p.lastIndexOf("/");
    return i < 0 ? "" : p.slice(0, i);
  }
  function resolveNoteSrc(baseFile, src) {
    if (!src || /^(https?:|data:|blob:)/i.test(src)) return "";
    let raw = String(src).replace(/\\\\/g, "/");
    if (raw.startsWith("./")) raw = raw.slice(2);
    if (raw.toLowerCase().startsWith(".afn/notes/")) {
      while (raw.startsWith("/")) raw = raw.slice(1);
      return raw;
    }
    const parts = (noteDir(baseFile) ? noteDir(baseFile) + "/" + raw : raw).split("/");
    const stack = [];
    for (const part of parts) {
      if (!part || part === ".") continue;
      if (part === "..") stack.pop();
      else stack.push(part);
    }
    const out = stack.join("/");
    return out.toLowerCase().startsWith(".afn/notes/") ? out : "";
  }
  function hydrateNoteImages(rootEl, baseFile) {
    if (!rootEl) return;
    dropBlobs(notePreviewBlobs);
    rootEl.querySelectorAll("img[data-note-src]").forEach((img) => {
      const path = resolveNoteSrc(baseFile, img.getAttribute("data-note-src") || "");
      if (!path) return;
      fetchNoteUrl(path, notePreviewBlobs).then((url) => { if (url) img.src = url; });
    });
  }
  const noteDirsOpen = {};
  function noteTreeNodes(docs) {
    const root = { dirs: {}, files: [] };
    (docs || []).forEach((d) => {
      const parts = String(d.name || "").split("/").filter(Boolean);
      let node = root;
      for (let i = 0; i < parts.length - 1; i++) {
        const name = parts[i];
        if (!node.dirs[name]) node.dirs[name] = { dirs: {}, files: [] };
        node = node.dirs[name];
      }
      if (parts.length) node.files.push(d);
    });
    return root;
  }
  function noteSplitName(base) {
    const name = String(base || "");
    const i = name.lastIndexOf(".");
    if (i <= 0 || i >= name.length - 1) return { stem: name, ext: "" };
    return { stem: name.slice(0, i), ext: name.slice(i) };
  }
  function noteTreeHtml(node, slug, prefix, current) {
    let html = "";
    Object.keys(node.dirs).sort().forEach((name) => {
      const path = prefix ? prefix + "/" + name : name;
      const open = noteDirsOpen[slug + "/" + path] !== false;
      html += '<div class="note-branch"><button type="button" class="note-dir-btn' + (open ? "" : " shut") + '" data-tip="' + noteEsc(name) + '" data-note-dir="' + noteEsc(slug) + '" data-dir-path="' + noteEsc(path) + '"><span class="chev">' + (open ? "▾" : "▸") + '</span><span class="note-label">' + noteEsc(name) + '</span></button><div class="note-dir"' + (open ? "" : " hidden") + ">" + noteTreeHtml(node.dirs[name], slug, path, current) + "</div></div>";
    });
    node.files.slice().sort((a, b) => String(a.name).localeCompare(String(b.name))).forEach((d) => {
      const rel = String(d.name || "");
      const base = rel.split("/").pop();
      const parts = noteSplitName(base);
      const on = rel === current ? " on" : "";
      const ext = parts.ext ? '<span class="note-ext">' + noteEsc(parts.ext) + "</span>" : "";
      html += '<button type="button" class="note-file' + on + '" data-tip="' + noteEsc(base) + '" data-note-task="' + noteEsc(slug) + '" data-note-file="' + noteEsc(rel) + '"><span class="note-label">' + noteEsc(parts.stem) + "</span>" + ext + "</button>";
    });
    return html;
  }
  let noteTipEl = null;
  function hideNoteTip() {
    if (noteTipEl) noteTipEl.hidden = true;
  }
  function placeNoteTip(anchor, full) {
    const text = String(full || "").trim();
    if (!anchor || !text) { hideNoteTip(); return; }
    if (!noteTipEl) {
      noteTipEl = document.createElement("div");
      noteTipEl.className = "note-tip";
      noteTipEl.setAttribute("role", "tooltip");
      document.body.appendChild(noteTipEl);
    }
    noteTipEl.textContent = text;
    noteTipEl.hidden = false;
    const r = anchor.getBoundingClientRect();
    const w = noteTipEl.offsetWidth;
    const h = noteTipEl.offsetHeight;
    let left = r.left;
    let top = r.bottom + 6;
    if (left + w > window.innerWidth - 8) left = Math.max(8, window.innerWidth - w - 8);
    if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 6);
    noteTipEl.style.left = left + "px";
    noteTipEl.style.top = top + "px";
  }
  function showNoteTip(btn) {
    const label = btn.querySelector(".note-label");
    const full = btn.getAttribute("data-tip") || "";
    if (!label || !full || label.scrollWidth <= label.clientWidth + 1) { hideNoteTip(); return; }
    placeNoteTip(btn, full);
  }
  function paintNoteTree(note, current) {
    const box = document.getElementById("note-tree");
    if (!box) return;
    hideNoteTip();
    const docs = note && note.docs ? note.docs : [];
    const collapsed = box.classList.contains("is-collapsed");
    box.innerHTML = '<div class="note-tree-bar"><span class="note-tree-title">Archivos</span><button type="button" class="note-tree-toggle" data-note-tree-toggle title="Ocultar o mostrar archivos">' + (collapsed ? "›" : "‹") + '</button></div><div class="note-tree-body">' + noteTreeHtml(noteTreeNodes(docs), note.slug || "", "", current || "") + "</div>";
  }
  function paintGallery(note) {
    const box = document.getElementById("note-gallery");
    if (!box) return;
    const docs = note && note.docs ? note.docs : [];
    if (docs.length < 2) { box.hidden = true; box.innerHTML = ""; return; }
    box.hidden = false;
    box.innerHTML = docs.map((d) => {
      const base = String(d.name || noteBaseName(d.title));
      const open = ' data-note-task="' + noteEsc(note.slug) + '" data-note-file="' + noteEsc(d.name) + '"';
      if (d.kind === "image" && d.file) {
        return '<button type="button" class="note-thumb"' + open + '><img alt="" data-note-blob="' + noteEsc(d.file) + '"><span>' + noteEsc(base) + "</span></button>";
      }
      return '<button type="button" class="note-chip"' + open + '><span class="k">' + noteEsc(noteKindLabel(d.kind)) + "</span><span>" + noteEsc(base) + "</span></button>";
    }).join("");
    box.querySelectorAll("img[data-note-blob]").forEach((img) => {
      fetchNoteUrl(img.getAttribute("data-note-blob") || "", noteViewBlobs).then((url) => { if (url) img.src = url; });
    });
  }
  function noteGroupKey(name) {
    return String(name || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
  }
  function noteGroupNamesNow() {
    const seen = {};
    const out = [];
    function add(name) {
      const clean = String(name || "").trim();
      const key = noteGroupKey(clean);
      if (!key || key === "todas" || key === "sin grupo" || key === "__none__" || seen[key]) return;
      seen[key] = true;
      out.push(clean);
    }
    (noteGroups || []).forEach(add);
    notes.forEach((n) => add(n.group));
    out.sort((a, b) => a.localeCompare(b, "es"));
    return out;
  }
  function renderNoteGroups() {
    const box = document.getElementById("notes-groups");
    const list = document.getElementById("note-group-list");
    const names = noteGroupNamesNow();
    if (list) list.innerHTML = names.map((name) => "<option value=\\"" + noteEsc(name) + "\\"></option>").join("");
    if (!box) return;
    const chips = [{ id: "*", label: "Todas", count: notes.length }, { id: "__none__", label: "Sin grupo", count: notes.filter((n) => !String(n.group || "").trim()).length }].concat(names.map((name) => ({ id: name, label: name, count: notes.filter((n) => noteGroupKey(n.group) === noteGroupKey(name)).length })));
    box.innerHTML = chips.map((c) => '<button type="button" class="note-filter' + (noteGroupFilter === c.id ? " on" : "") + '" data-note-group-filter="' + noteEsc(c.id) + '">' + noteEsc(c.label) + ' <span>' + c.count + "</span></button>").join("");
  }
  function noteExcerptText(n) {
    const docs = n.docs || [];
    let doc = null;
    for (let i = 0; i < docs.length; i++) if (/readme/i.test(docs[i].name || "")) { doc = docs[i]; break; }
    if (!doc) for (let i = 0; i < docs.length; i++) if ((docs[i].kind || "markdown") === "markdown" && docs[i].markdown) { doc = docs[i]; break; }
    if (!doc) doc = docs[0];
    const raw = String((doc && doc.markdown) || "").replace(/\`\`\`[\s\S]*?\`\`\`/g, " ").replace(/!\[[^\]]*]\([^)]*\)/g, " ").replace(/[#>*_\`~|[\]()]/g, " ").replace(/\s+/g, " ").trim();
    if (!raw) return "";
    return raw.length > 180 ? raw.slice(0, 177) + "…" : raw;
  }
  function noteCardHtml(n) {
    const q = [n.title, n.group, n.slug, n.rel, n.status].concat((n.docs || []).map((d) => (d.title || "") + " " + (d.name || ""))).join(" ");
    const badge = n.group ? '<span class="note-pill group">' + noteEsc(n.group) + "</span>" : '<span class="note-pill quiet">Sin grupo</span>';
    const excerpt = noteExcerptText(n);
    const preview = excerpt ? '<span class="note-excerpt">' + noteEsc(excerpt) + "</span>" : "";
    return '<article class="tile note-card" data-q="' + noteEsc(q) + '"><button type="button" class="note-open" data-note-task="' + noteEsc(n.slug) + '"><div class="note-card-top"><span class="note-pill">' + noteEsc(noteStatus(n.status)) + "</span>" + badge + "</div><strong>" + noteEsc(n.title) + "</strong>" + preview + '<span class="muted">' + noteEsc(noteFilesLine(n)) + "</span><code>" + noteEsc(n.rel || n.slug) + '</code></button><div class="note-card-edit"><label class="note-title-field">Editar título<input data-note-title-input readonly value="' + noteEsc(n.title) + '" maxlength="160" aria-label="Título de la nota. Clic para verlo y editarlo completo."></label><div class="note-card-row"><label>Grupo<input data-note-group-input list="note-group-list" value="' + noteEsc(n.group || "") + '" maxlength="40" placeholder="Sin grupo" aria-label="Grupo de la nota"></label><button type="button" class="btn" data-note-title-save="' + noteEsc(n.slug) + '">Guardar</button></div></div></article>';
  }
  let noteSearchLeaveAsked = false;
  function backToNoteList() {
    if (!leaveNoteOk()) return false;
    const list = document.getElementById("notes-list");
    const reader = document.getElementById("notes-reader");
    if (list) list.hidden = false;
    if (reader) reader.hidden = true;
    document.querySelector("main")?.classList.remove("note-focus");
    document.body.classList.remove("note-reading");
    setNoteMax(false);
    if (location.hash.startsWith("#n-")) location.hash = "notas";
    return true;
  }
  function notesQueryLabel(found, raw) {
    const q = String(raw || "").trim();
    if (!q) return "";
    const n = found.notes.length;
    if (!n) return "Nada en el título ni dentro de las notas.";
    if (found.via === "title") return n + (n === 1 ? " coincidencia en el título" : " coincidencias en el título");
    return "Nada en el título. " + n + (n === 1 ? " coincidencia dentro de la nota" : " coincidencias dentro de la nota");
  }
  function renderNoteCards() {
    const grid = document.getElementById("notes-grid");
    const btn = document.querySelector("nav button[data-go='notas']");
    if (btn) btn.textContent = "Notas (" + notes.length + ")";
    const rawQ = document.getElementById("notes-q")?.value || "";
    const found = filterNotesForView(notes, noteGroupFilter, rawQ);
    const hint = document.getElementById("notes-q-hint");
    if (hint) hint.textContent = notesQueryLabel(found, rawQ);
    renderNoteGroups();
    if (!grid) return;
    if (!notes.length) {
      grid.innerHTML = '<div class="empty">No hay notas en <code>.afn/notes/</code>. Creá una carpeta en <code>.afn/notes/tareas/</code> y un README.md adentro.</div>';
      return;
    }
    if (!found.notes.length) {
      const inGroup = noteGroupFilter && noteGroupFilter !== "*";
      grid.innerHTML = inGroup && !String(rawQ || "").trim()
        ? '<div class="empty">Este grupo todavía no tiene notas. En una tarjeta escribí ese nombre en Grupo y guardá. Si el grupo queda vacío, la nota sigue suelta.</div>'
        : '<div class="empty">Nada en el título ni dentro de las notas de esta vista.</div>';
      return;
    }
    grid.innerHTML = found.notes.map(noteCardHtml).join("");
    const globalQ = (document.getElementById("q")?.value || "").trim().toLowerCase();
    if (globalQ) {
      grid.querySelectorAll("[data-q]").forEach((el) => {
        const hay = (el.getAttribute("data-q") || "").toLowerCase();
        el.hidden = !hay.includes(globalQ);
      });
    }
  }
  let noteTitleModalSlug = "";
  function openNoteTitleModal(slug, preset) {
    const note = notesBy[slug];
    const modal = document.getElementById("note-title-modal");
    if (!note || !modal) return;
    hideNoteTip();
    noteTitleModalSlug = slug;
    const title = document.getElementById("note-title-modal-input");
    const group = document.getElementById("note-title-modal-group");
    const status = document.getElementById("note-title-modal-status");
    const rel = document.getElementById("note-title-modal-rel");
    const files = document.getElementById("note-title-modal-files");
    const when = document.getElementById("note-title-modal-when");
    const msg = document.getElementById("note-title-modal-msg");
    const titleValue = preset && preset.title != null ? preset.title : (note.title || "");
    const groupValue = preset && preset.group != null ? preset.group : (note.group || "");
    if (title) title.value = titleValue;
    if (group) group.value = groupValue;
    if (status) status.textContent = noteStatus(note.status);
    if (rel) rel.textContent = note.rel || note.slug || "";
    if (when) when.textContent = note.updatedAt ? String(note.updatedAt).replace("T", " ").slice(0, 16) : "Sin fecha";
    const preview = document.getElementById("note-title-modal-preview");
    if (preview) {
      const doc = (note.docs || []).find((d) => d.markdown);
      const text = doc ? String(doc.markdown || "").replace(/\\s+/g, " ").trim() : "";
      preview.textContent = text ? text.slice(0, 320) : "Sin texto";
    }
    if (files) {
      const docs = note.docs || [];
      files.textContent = docs.length ? docs.map((d) => (d.name || noteBaseName(d.title)) + (d.kind ? " · " + noteKindLabel(d.kind) : "")).join("\\n") : "Sin archivos";
    }
    if (msg) msg.textContent = "El título se edita completo acá. El grupo es opcional.";
    modal.hidden = false;
    if (title) {
      title.focus();
      const end = title.value.length;
      if (title.setSelectionRange) title.setSelectionRange(end, end);
    }
  }
  function closeNoteTitleModal() {
    const modal = document.getElementById("note-title-modal");
    if (modal) modal.hidden = true;
    noteTitleModalSlug = "";
  }
  async function saveNoteTitle(slug, title, group) {
    const note = notesBy[slug];
    const hint = document.getElementById("notes-q-hint");
    const msg = document.getElementById("note-msg");
    const readerOpen = document.getElementById("notes-reader") && !document.getElementById("notes-reader").hidden;
    const modal = document.getElementById("note-title-modal");
    const modalOn = Boolean(modal && !modal.hidden && noteTitleModalSlug === slug);
    const modalMsg = document.getElementById("note-title-modal-msg");
    const say = (t) => {
      if (modalOn && modalMsg) modalMsg.textContent = t;
      if (readerOpen && msg) msg.textContent = t;
      else if (hint) hint.textContent = t;
    };
    if (!note) return;
    const next = String(title || "").trim();
    if (!next) { say("El título no puede quedar vacío."); return; }
    if (!window.AFN_API || !window.AFN_API.token) { say("Abrí el dashboard del servidor para guardar el título."); return; }
    say("Guardando…");
    try {
      const r = await fetch((window.AFN_API.base || "") + "/api/notes/title", {
        method: "PUT",
        headers: { "content-type": "application/json", "x-afn-token": window.AFN_API.token },
        body: JSON.stringify({ rel: note.rel, slug: note.slug, title: next, group: String(group || "") }),
      });
      const j = await r.json();
      if (!j || !j.ok) { say((j && j.error) || "No pude guardar."); return; }
      note.title = j.title || next;
      note.group = j.group || "";
      if (Array.isArray(j.groups)) noteGroups = j.groups;
      renderNoteCards();
      const input = document.getElementById("note-title");
      const groupInput = document.getElementById("note-group");
      if (input && document.getElementById("note-dl")?.dataset.slug === note.slug) input.value = note.title;
      if (groupInput && document.getElementById("note-dl")?.dataset.slug === note.slug) groupInput.value = note.group || "";
      if (modalOn) {
        const modalTitle = document.getElementById("note-title-modal-input");
        const modalGroup = document.getElementById("note-title-modal-group");
        if (modalTitle) modalTitle.value = note.title;
        if (modalGroup) modalGroup.value = note.group || "";
      }
      const crumb = document.getElementById("note-crumb");
      if (crumb && document.getElementById("note-dl")?.dataset.slug === note.slug) crumb.textContent = note.rel ? (note.title + " · " + note.rel) : note.title;
      say(note.group ? "Guardado en " + note.group + "." : "Guardado, sin grupo.");
    } catch (err) {
      say("No pude guardar el título.");
    }
  }
  function applyNotes(list, groups) {
    notes = Array.isArray(list) ? list : [];
    if (Array.isArray(groups)) noteGroups = groups;
    Object.keys(notesBy).forEach((k) => { delete notesBy[k]; });
    notes.forEach((n) => { notesBy[n.slug] = n; });
    renderNoteCards();
  }
  async function createNoteGroup() {
    const input = document.getElementById("notes-group-new");
    const hint = document.getElementById("notes-q-hint");
    const name = input ? String(input.value || "").trim() : "";
    if (!name) { if (hint) hint.textContent = "Escribí el nombre del grupo."; return; }
    if (!window.AFN_API || !window.AFN_API.token) { if (hint) hint.textContent = "Abrí el dashboard del servidor para crear el grupo."; return; }
    try {
      const r = await fetch((window.AFN_API.base || "") + "/api/notes/groups", {
        method: "POST",
        headers: { "content-type": "application/json", "x-afn-token": window.AFN_API.token },
        body: JSON.stringify({ name: name }),
      });
      const j = await r.json();
      if (!j || !j.ok) { if (hint) hint.textContent = (j && j.error) || "No pude crear el grupo."; return; }
      noteGroups = Array.isArray(j.groups) ? j.groups : noteGroups.concat([j.name]);
      noteGroupFilter = j.name || name;
      if (input) input.value = "";
      if (hint) hint.textContent = "Grupo " + (j.name || name) + " listo. Elegilo en una nota y guardá, o dejala sin grupo.";
      renderNoteCards();
    } catch (err) {
      if (hint) hint.textContent = "No pude crear el grupo.";
    }
  }
  let notesLoading = null;
  function refreshNotes() {
    const st = document.getElementById("notes-sync");
    if (!window.AFN_API || !window.AFN_API.token) {
      if (st) st.textContent = "";
      return Promise.resolve();
    }
    if (notesLoading) return notesLoading;
    if (st) st.textContent = "Leyendo .afn/notes…";
    notesLoading = fetch((window.AFN_API.base || "") + "/api/notes", {
      headers: { "x-afn-token": window.AFN_API.token },
    }).then((r) => r.json()).then((j) => {
      if (!j || !j.ok || !Array.isArray(j.notes)) throw new Error((j && j.error) || "notes");
      const reading = parseNoteHash(location.hash);
      applyNotes(j.notes, j.groups);
      if (st) st.textContent = notes.length + (notes.length === 1 ? " nota en disco" : " notas en disco");
      if (reading.slug && notesBy[reading.slug] && location.hash.startsWith("#n-") && !noteDirty()) showNote(reading.slug, reading.file);
    }).catch(() => {
      if (st) st.textContent = "No pude releer las notas. Recargá la página.";
    }).finally(() => { notesLoading = null; });
    return notesLoading;
  }
  let noteSavedText = "";
  let notePreviewTimer = 0;
  let notePreviewSeq = 0;
  function noteDirty() {
    const ed = document.getElementById("note-ed");
    if (!ed || document.getElementById("notes-reader")?.hidden) return false;
    return ed.value !== noteSavedText;
  }
  function leaveNoteOk() {
    if (!noteDirty()) return true;
    return confirm("Hay cambios sin guardar. ¿Salir sin guardar?");
  }
  function setNoteMax(on) {
    const next = typeof on === "boolean" ? on : !document.body.classList.contains("note-max");
    document.body.classList.toggle("note-max", next);
    const bar = document.getElementById("note-max-bar");
    if (bar) bar.hidden = !next;
    const label = document.getElementById("note-max-title");
    const title = document.getElementById("note-title");
    if (label) label.textContent = (title && title.value) || "Nota";
    document.querySelectorAll("[data-note-max]").forEach((b) => { b.textContent = next ? "Reducir" : "Ampliar"; });
  }
  function setNoteMode(mode) {
    const split = document.getElementById("note-split");
    const next = mode === "edit" || mode === "view" ? mode : "both";
    if (split) split.className = "note-split mode-" + next;
    document.querySelectorAll("[data-note-mode]").forEach((b) => b.classList.toggle("on", b.dataset.noteMode === next));
    requestAnimationFrame(() => { if (window.afnEditorPaint) window.afnEditorPaint("note-ed"); });
  }
  function paintNotePreview() {
    const kind = document.getElementById("note-kind")?.dataset.kind || "markdown";
    const text = document.getElementById("note-ed")?.value || "";
    const art = document.getElementById("note-article");
    const frame = document.getElementById("note-frame");
    if (kind === "text" || kind === "script") {
      if (frame) { frame.hidden = true; frame.srcdoc = ""; }
      if (art) { art.hidden = false; art.innerHTML = "<pre class='md-pre'><code>" + noteEsc(text) + "</code></pre>"; }
      return;
    }
    if (kind === "html") {
      if (art) art.hidden = true;
      if (frame) { frame.hidden = false; frame.srcdoc = text; }
      return;
    }
    if (frame) { frame.hidden = true; frame.srcdoc = ""; }
    if (art) art.hidden = false;
    if (!window.AFN_API || !window.AFN_API.token) return;
    const seq = ++notePreviewSeq;
    fetch((window.AFN_API.base || "") + "/api/notes/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-afn-token": window.AFN_API.token },
      body: JSON.stringify({ text: text }),
    }).then((r) => r.json()).then((j) => {
      if (seq !== notePreviewSeq || !art || !j || !j.ok) return;
      art.innerHTML = j.html || "<p class='muted'>Vacío.</p>";
      hydrateNoteImages(art, document.getElementById("note-dl")?.dataset.path || "");
    }).catch(() => {});
  }
  function showNotePreview(doc) {
    const kind = doc && doc.kind === "html" ? "html" : (doc && (doc.kind === "text" || doc.kind === "script") ? doc.kind : "markdown");
    const art = document.getElementById("note-article");
    const frame = document.getElementById("note-frame");
    const text = document.getElementById("note-ed")?.value || "";
    if (kind === "html") {
      if (art) art.hidden = true;
      if (frame) { frame.hidden = false; frame.srcdoc = text; }
      return;
    }
    if (frame) { frame.hidden = true; frame.srcdoc = ""; }
    if (art) {
      art.hidden = false;
      art.innerHTML = kind === "text" || kind === "script"
        ? "<pre class='md-pre'><code>" + noteEsc(text) + "</code></pre>"
        : ((doc && doc.html) || "<p class='muted'>Vacío.</p>");
      if (kind !== "text" && kind !== "script") hydrateNoteImages(art, doc && doc.file ? doc.file : "");
    }
  }
  function saveOpenNote() {
    const msg = document.getElementById("note-msg");
    const dl = document.getElementById("note-dl");
    const ed = document.getElementById("note-ed");
    const filePath = dl?.dataset.path || "";
    const text = ed ? ed.value : "";
    if (!window.AFN_API || !window.AFN_API.token) {
      if (msg) msg.textContent = "Abrí el dashboard en 127.0.0.1 para guardar.";
      return;
    }
    if (!filePath) return;
    if (msg) msg.textContent = "Guardando…";
    fetch((window.AFN_API.base || "") + "/api/notes", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-afn-token": window.AFN_API.token },
      body: JSON.stringify({ path: filePath, text: text }),
    }).then((r) => r.json()).then((j) => {
      if (!j || !j.ok) throw new Error((j && j.error) || "no se guardó");
      noteSavedText = text;
      const t = notesBy[dl.dataset.slug];
      const doc = (t?.docs || []).find((d) => d.name === dl.dataset.file);
      if (doc) {
        doc.markdown = text;
        if (j.kind !== "html" && j.html) doc.html = j.html;
      }
      const art = document.getElementById("note-article");
      if (j.kind !== "html" && art && j.html) art.innerHTML = j.html;
      if (msg) msg.textContent = "Guardado en " + (j.path || filePath);
    }).catch((err) => {
      if (msg) msg.textContent = String(err && err.message || err);
    });
  }
  const flowMd = document.getElementById("flow-md")?.textContent || "";
  const stage = { s: 1, x: 0, y: 0, drag: false, px: 0, py: 0 };

  function downloadText(filename, text) {
    const blob = new Blob([text], { type: "text/markdown;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1500);
  }

  function prepSvg(el) {
    const svg = el?.querySelector("svg");
    if (!svg) return;
    svg.removeAttribute("width");
    svg.removeAttribute("height");
    svg.style.maxWidth = "none";
    svg.style.width = "auto";
    svg.style.height = "auto";
    svg.style.minWidth = "720px";
  }

  function applyZoom() {
    const svg = document.querySelector("#ov-stage svg");
    if (!svg) return;
    svg.style.transformOrigin = "0 0";
    svg.style.transform = "translate(" + stage.x + "px," + stage.y + "px) scale(" + stage.s + ")";
  }

  function resetZoom() {
    stage.s = 1;
    stage.x = 24;
    stage.y = 24;
    applyZoom();
  }

  async function render(el, src) {
    if (!el || !src) return;
    try {
      el.removeAttribute("data-processed");
      el.innerHTML = "";
      el.textContent = src;
      await mermaid.run({ nodes: [el] });
      prepSvg(el);
    } catch (_) { /* overlay igual muestra el título */ }
  }

  function applySearch() {
    const q = (document.getElementById("q")?.value || "").trim().toLowerCase();
    let hits = 0;
    document.querySelectorAll("[data-q]").forEach((el) => {
      const hay = (el.getAttribute("data-q") || el.textContent || "").toLowerCase();
      const ok = !q || hay.includes(q);
      el.hidden = !ok;
      if (ok && q) hits += 1;
    });
    const empty = document.getElementById("q-empty");
    if (empty) empty.hidden = !q || hits > 0;
    const n = document.getElementById("q-count");
    if (n) n.textContent = q ? (hits + " coincidencias") : "";
    document.querySelectorAll("[data-view]").forEach((sec) => {
      if (!q) return;
      const onView = document.querySelector("nav button.on")?.dataset.go;
      if ((sec.getAttribute("data-view") === "sql" && onView === "sql") || (sec.getAttribute("data-view") === "comparar" && onView === "comparar") || (sec.getAttribute("data-view") === "editor" && onView === "editor")) {
        sec.hidden = false;
        return;
      }
      const any = Array.from(sec.querySelectorAll("[data-q]")).some((el) => !el.hidden);
      sec.hidden = !any;
    });
    if (typeof window.afnSqlFind === "function") window.afnSqlFind(document.getElementById("q")?.value || "");
    if (!q) {
      const on = document.querySelector("nav button.on")?.dataset.go || "readme";
      showView(on);
    }
  }

  function showView(id) {
    document.querySelectorAll("[data-view]").forEach((n) => n.hidden = n.getAttribute("data-view") !== id);
    document.querySelectorAll("nav button").forEach((b) => b.classList.toggle("on", b.dataset.go === id));
    const sqlPreview = document.getElementById("wb-sql-inspect");
    if (id !== "sql" && sqlPreview) sqlPreview.classList.remove("fs");
    const wide = id === "sql" || id === "comparar" || id === "editor";
    const notesOn = id === "notas";
    const project = document.getElementById("afn-project");
    if (project) project.hidden = wide;
    const shell = document.querySelector("main");
    if (shell) {
      shell.classList.toggle("sql-focus", wide);
      shell.classList.toggle("notes-on", notesOn);
      if (!notesOn) {
        shell.classList.remove("note-focus");
        document.body.classList.remove("note-reading");
        setNoteMax(false);
      }
    }
    const top = document.querySelector(".top");
    if (top) top.hidden = notesOn;
    document.body.classList.toggle("notes-on", notesOn);
    if (id === "mapa") render(document.getElementById("flow-mermaid"), document.getElementById("flow-src").textContent);
    if (id === "capas") render(document.getElementById("layers-mermaid"), document.getElementById("layers-src").textContent);
    if (id === "howto") render(document.getElementById("e2e-mermaid"), document.getElementById("e2e-src").textContent);
    if (id === "skills" && window.afnSkillsOnShow) window.afnSkillsOnShow();
    if (id === "extract" && window.afnExtractOnShow) window.afnExtractOnShow();
    if (id === "notas" && !location.hash.startsWith("#n-")) {
      const list = document.getElementById("notes-list");
      const reader = document.getElementById("notes-reader");
      if (list) list.hidden = false;
      if (reader) reader.hidden = true;
      document.querySelector("main")?.classList.remove("note-focus");
      document.body.classList.remove("note-reading");
      setNoteMax(false);
      refreshNotes();
    }
  }

  function markNoteScriptLink(filePath) {
    const btn = document.getElementById("note-script");
    if (!btn || !filePath || !window.AFN_API || !window.AFN_API.token) return;
    fetch((window.AFN_API.base || "") + "/api/scripts", {
      headers: { "x-afn-token": window.AFN_API.token },
    }).then((r) => r.json()).then((j) => {
      if (document.getElementById("note-dl")?.dataset.path !== filePath) return;
      const hit = (j.notes || []).find((n) => n.file === filePath && n.runnerId);
      if (!hit) return;
      btn.textContent = "Abrir en Scripts";
      btn.dataset.runner = hit.runnerId;
    }).catch(() => {});
  }
  function showNote(slug, file) {
    const reader = document.getElementById("notes-reader");
    const opening = !reader || reader.hidden;
    showView("notas");
    const list = document.getElementById("notes-list");
    const t = notesBy[slug];
    if (!t) {
      if (list) list.hidden = false;
      if (reader) reader.hidden = true;
      document.querySelector("main")?.classList.remove("note-focus");
      document.body.classList.remove("note-reading");
      setNoteMax(false);
      if (location.hash !== "#notas") location.hash = "notas";
      return;
    }
    if (list) list.hidden = true;
    if (reader) reader.hidden = false;
    const doc = (t.docs || []).find((d) => d.name === file) || t.docs[0];
    const crumb = document.getElementById("note-crumb");
    const st = document.getElementById("note-status");
    if (crumb) crumb.textContent = t.rel ? (t.title + " · " + t.rel) : t.title;
    const titleInput = document.getElementById("note-title");
    const groupInput = document.getElementById("note-group");
    if (titleInput) titleInput.value = t.title || "";
    if (groupInput) groupInput.value = t.group || "";
    if (st) st.textContent = noteStatus(t.status);
    const toc = document.getElementById("note-toc");
    noteViewGen += 1;
    dropBlobs(noteViewBlobs);
    dropBlobs(notePreviewBlobs);
    if (toc) {
      toc.hidden = (t.docs || []).length < 2;
      toc.innerHTML = (t.docs || []).map((d) => {
        const on = doc && d.name === doc.name ? " on" : "";
        return '<button type="button" class="btn' + on + '" data-note-task="' + noteEsc(t.slug) + '" data-note-file="' + noteEsc(d.name) + '">' + noteEsc(d.name || noteBaseName(d.title)) + "</button>";
      }).join("");
    }
    if (opening && window.innerWidth < 1440) document.getElementById("note-tree")?.classList.add("is-collapsed");
    paintNoteTree(t, doc ? doc.name : "");
    const kind = doc && (doc.kind === "html" || doc.kind === "pdf" || doc.kind === "file" || doc.kind === "image" || doc.kind === "text" || doc.kind === "script") ? doc.kind : "markdown";
    const binary = kind === "pdf" || kind === "file" || kind === "image";
    const kindEl = document.getElementById("note-kind");
    if (kindEl) {
      kindEl.dataset.kind = kind;
      kindEl.textContent = noteKindLabel(kind);
    }
    if (reader) reader.classList.toggle("binary", binary);
    document.querySelectorAll("[data-note-mode]").forEach((el) => { el.hidden = binary; });
    const saveBtn = document.getElementById("note-save");
    if (saveBtn) saveBtn.hidden = binary || kind === "text" || kind === "script";
    const linkBtn = document.getElementById("note-script");
    if (linkBtn) {
      linkBtn.hidden = kind !== "script";
      linkBtn.textContent = "Asociar a Scripts";
      linkBtn.dataset.runner = "";
    }
    const ed = document.getElementById("note-ed");
    if (ed) ed.value = binary ? "" : (doc ? (doc.markdown || "") : "");
    noteSavedText = ed ? ed.value : "";
    if (kind === "markdown") setNoteMode("view");
    if (!binary && window.afnEditorPaint) window.afnEditorPaint("note-ed");
    if (!binary) showNotePreview(doc);
    const bin = document.getElementById("note-binary");
    const pdf = document.getElementById("note-pdf");
    const img = document.getElementById("note-img");
    const hint = document.getElementById("note-binary-hint");
    if (bin) bin.hidden = !binary;
    if (pdf) { pdf.hidden = true; pdf.removeAttribute("src"); }
    if (img) { img.hidden = true; img.removeAttribute("src"); }
    if (hint) hint.hidden = kind === "pdf" || kind === "image";
    const binName = document.getElementById("note-binary-name");
    if (binName) binName.textContent = doc ? (doc.name || doc.title || "") : "";
    if (binary && (kind === "pdf" || kind === "image") && doc && doc.file) {
      fetchNoteUrl(doc.file, noteViewBlobs).then((url) => {
        if (!url) return;
        if (kind === "image" && img) { img.hidden = false; img.alt = doc.name || ""; img.src = url; }
        if (kind === "pdf" && pdf) { pdf.hidden = false; pdf.src = url; }
      });
    }
    const dl = document.getElementById("note-dl");
    if (dl) {
      dl.dataset.slug = t.slug;
      dl.dataset.file = doc ? doc.name : "nota.md";
      dl.dataset.path = doc ? (doc.file || "") : "";
    }
    const msg = document.getElementById("note-msg");
    if (msg) msg.textContent = doc && doc.file ? doc.file : "";
    if (kind === "script" && doc && doc.file) markNoteScriptLink(doc.file);
    document.querySelector("main")?.classList.add("note-focus");
    document.body.classList.add("note-reading");
    if (document.body.classList.contains("note-max")) setNoteMax(true);
    const hash = noteHash(t.slug, doc ? doc.name : "");
    const cur = parseNoteHash(location.hash);
    if (cur.slug !== t.slug || cur.file !== (doc ? doc.name : "")) location.hash = hash;
  }

  async function openCanvas(title, src, file) {
    const ov = document.getElementById("overlay");
    if (!ov || !src) return;
    document.getElementById("ov-title").textContent = title || "Diagrama";
    document.getElementById("ov-meta").textContent = (file || "") + " · rueda = zoom · arrastrar = mover · + / −";
    ov.dataset.src = src;
    ov.hidden = false;
    ov.classList.add("wide");
    const host = document.getElementById("ov-mermaid");
    await render(host, src);
    resetZoom();
  }

  function openDiagram(slug) {
    const d = bySlug[slug];
    if (!d) return;
    location.hash = "d-" + slug;
    showView("diagramas");
    openCanvas(d.title, d.mermaid, d.file);
    document.getElementById("overlay").dataset.slug = slug;
  }

  function closeOverlay() {
    const ov = document.getElementById("overlay");
    ov.hidden = true;
    ov.classList.remove("wide");
    if (location.hash.startsWith("#d-")) history.replaceState(null, "", "#readme");
  }

  function toggleExpand() {
    const ov = document.getElementById("overlay");
    ov.classList.add("wide");
    resetZoom();
  }

  function downloadOpen() {
    const slug = document.getElementById("overlay").dataset.slug;
    const d = bySlug[slug];
    const src = document.getElementById("overlay").dataset.src || (d && d.mermaid) || "";
    const md = (d && d.markdown) || ("# " + (d?.title || "diagrama") + "\\n\\n\`\`\`mermaid\\n" + src + "\\n\`\`\`\\n");
    downloadText((d?.slug || "diagrama") + ".architecture.md", md);
  }

  document.addEventListener("mouseover", (e) => {
    const titleField = e.target.closest && e.target.closest(".note-title-field");
    if (titleField && !(e.target.closest && e.target.closest("#note-title-modal"))) {
      const input = titleField.querySelector("input");
      const full = input ? (input.value || input.getAttribute("placeholder") || "") : "";
      if (full) placeNoteTip(input || titleField, full);
      return;
    }
    const btn = e.target.closest && e.target.closest(".note-tree .note-file, .note-tree .note-dir-btn");
    if (btn) showNoteTip(btn);
  });
  document.addEventListener("mouseout", (e) => {
    const titleField = e.target.closest && e.target.closest(".note-title-field");
    if (titleField && (!e.relatedTarget || !titleField.contains(e.relatedTarget))) hideNoteTip();
    const btn = e.target.closest && e.target.closest(".note-tree .note-file, .note-tree .note-dir-btn");
    if (!btn || (e.relatedTarget && btn.contains(e.relatedTarget))) return;
    hideNoteTip();
  });
  document.addEventListener("scroll", hideNoteTip, true);
  window.addEventListener("click", (e) => {
    const go = e.target.closest("[data-go]");
    if (go) {
      e.preventDefault();
      if (!leaveNoteOk()) return;
      showView(go.dataset.go);
      location.hash = go.dataset.go;
    }
    if (e.target.closest("[data-note-max]")) {
      e.preventDefault();
      setNoteMax();
      return;
    }
    if (e.target.closest("#note-max-exit")) {
      e.preventDefault();
      setNoteMax(false);
      return;
    }
    const treeToggle = e.target.closest("[data-note-tree-toggle]");
    if (treeToggle) {
      e.preventDefault();
      const box = document.getElementById("note-tree");
      if (box) {
        box.classList.toggle("is-collapsed");
        treeToggle.textContent = box.classList.contains("is-collapsed") ? "›" : "‹";
      }
      return;
    }
    const dirBtn = e.target.closest("[data-note-dir]");
    if (dirBtn) {
      e.preventDefault();
      const branch = dirBtn.parentElement;
      const body = branch ? branch.querySelector(":scope > .note-dir") : null;
      const shut = Boolean(body && !body.hidden);
      if (body) body.hidden = shut;
      dirBtn.classList.toggle("shut", shut);
      const chev = dirBtn.querySelector(".chev");
      if (chev) chev.textContent = shut ? "▸" : "▾";
      noteDirsOpen[(dirBtn.dataset.noteDir || "") + "/" + (dirBtn.dataset.dirPath || "")] = !shut;
      return;
    }
    const groupFilter = e.target.closest("[data-note-group-filter]");
    if (groupFilter) {
      e.preventDefault();
      noteGroupFilter = groupFilter.dataset.noteGroupFilter || "*";
      renderNoteCards();
      return;
    }
    if (e.target.closest("#notes-group-add")) {
      e.preventDefault();
      createNoteGroup();
      return;
    }
    if (e.target.id === "note-title-modal") {
      closeNoteTitleModal();
      return;
    }
    if (e.target.closest("[data-note-title-close]")) {
      e.preventDefault();
      closeNoteTitleModal();
      return;
    }
    if (e.target.closest("#note-title-modal-save")) {
      e.preventDefault();
      const title = document.getElementById("note-title-modal-input");
      const group = document.getElementById("note-title-modal-group");
      const clean = String(title ? title.value : "").replace(/[\\r\\n]+/g, " ");
      saveNoteTitle(noteTitleModalSlug, clean, group ? group.value : "");
      return;
    }
    if (e.target.closest("#note-title-modal-open")) {
      e.preventDefault();
      const slug = noteTitleModalSlug;
      closeNoteTitleModal();
      if (slug) showNote(slug, "");
      return;
    }
    const titleField = e.target.closest(".note-title-field");
    if (titleField) {
      e.preventDefault();
      const card = titleField.closest(".note-card");
      const direct = titleField.querySelector("#note-title");
      const save = card ? card.querySelector("[data-note-title-save]") : null;
      const slug = direct ? ((document.getElementById("note-dl") || {}).dataset.slug || "") : (save ? save.dataset.noteTitleSave || "" : "");
      const titleInput = titleField.querySelector("input");
      const groupInput = card ? card.querySelector("[data-note-group-input]") : document.getElementById("note-group");
      openNoteTitleModal(slug, { title: titleInput ? titleInput.value : "", group: groupInput ? groupInput.value : "" });
      return;
    }
    const titleSave = e.target.closest("[data-note-title-save]");
    if (titleSave) {
      e.preventDefault();
      const card = titleSave.closest(".note-card");
      const input = card ? card.querySelector("[data-note-title-input]") : null;
      const group = card ? card.querySelector("[data-note-group-input]") : null;
      saveNoteTitle(titleSave.dataset.noteTitleSave || "", input ? input.value : "", group ? group.value : "");
      return;
    }
    if (e.target.closest("#note-title-save")) {
      e.preventDefault();
      const open = document.getElementById("note-dl");
      const input = document.getElementById("note-title");
      const group = document.getElementById("note-group");
      saveNoteTitle((open && open.dataset.slug) || "", input ? input.value : "", group ? group.value : "");
      return;
    }
    const noteBtn = e.target.closest("[data-note-task]");
    if (noteBtn) {
      e.preventDefault();
      const nextFile = noteBtn.dataset.noteFile || "";
      const open = document.getElementById("note-dl");
      const same = open && !document.getElementById("notes-reader")?.hidden && open.dataset.slug === noteBtn.dataset.noteTask && (open.dataset.file || "") === nextFile;
      if (!same && !leaveNoteOk()) return;
      showNote(noteBtn.dataset.noteTask, nextFile);
    }
    const modeBtn = e.target.closest("[data-note-mode]");
    if (modeBtn) { e.preventDefault(); setNoteMode(modeBtn.dataset.noteMode); }
    if (e.target.closest("#note-save")) { e.preventDefault(); saveOpenNote(); }
    if (e.target.closest("#notes-refresh")) { e.preventDefault(); refreshNotes(); }
    if (e.target.closest("[data-note-back]")) {
      e.preventDefault();
      if (!leaveNoteOk()) return;
      showNote("", "");
    }
    if (e.target.closest("#note-script")) {
      e.preventDefault();
      const btn = document.getElementById("note-script");
      const b = document.getElementById("note-dl");
      const filePath = b?.dataset.path || "";
      const noteMsg = document.getElementById("note-msg");
      if (btn && btn.dataset.runner) {
        if (window.afnReloadScripts) window.afnReloadScripts();
        showView("scripts");
        location.hash = "scripts";
        return;
      }
      if (!filePath || !window.AFN_API || !window.AFN_API.token) {
        if (noteMsg) noteMsg.textContent = "Abrí el dashboard del servidor para asociar el script.";
        return;
      }
      if (noteMsg) noteMsg.textContent = "Asociando…";
      fetch((window.AFN_API.base || "") + "/api/notes/script", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-afn-token": window.AFN_API.token },
        body: JSON.stringify({ path: filePath }),
      }).then((r) => r.json()).then((j) => {
        if (!j || !j.ok) throw new Error((j && j.error) || "no se pudo asociar");
        if (btn) {
          btn.textContent = "Abrir en Scripts";
          btn.dataset.runner = (j.runner && j.runner.id) || "1";
        }
        if (noteMsg) noteMsg.textContent = "Quedó en Scripts. Ahí se ejecuta con parámetros o sin ellos.";
        if (window.afnReloadScripts) window.afnReloadScripts();
        showView("scripts");
        location.hash = "scripts";
      }).catch((err) => {
        if (noteMsg) noteMsg.textContent = err.message || "No pude asociar el script.";
      });
      return;
    }
    if (e.target.closest("[data-dl-note]")) {
      e.preventDefault();
      const b = document.getElementById("note-dl");
      const ed = document.getElementById("note-ed");
      const name = String(b?.dataset.file || "nota.md").split("/").pop();
      const kind = document.getElementById("note-kind")?.dataset.kind || "markdown";
      const filePath = b?.dataset.path || "";
      const binary = kind === "pdf" || kind === "file" || kind === "image";
      if (!binary && ed) {
        const mime = kind === "html" ? "text/html;charset=utf-8" : "text/markdown;charset=utf-8";
        const blob = new Blob([ed.value], { type: mime });
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = name;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1500);
        return;
      }
      if (!window.AFN_API || !window.AFN_API.token || !filePath) return;
      fetch((window.AFN_API.base || "") + "/api/notes/file?path=" + encodeURIComponent(filePath), {
        headers: { "x-afn-token": window.AFN_API.token },
      }).then((r) => { if (!r.ok) throw new Error("descarga"); return r.blob(); }).then((blob) => {
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = name;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1500);
      }).catch(() => {
        const msg = document.getElementById("note-msg");
        if (msg) msg.textContent = "No pude descargar el archivo.";
      });
    }
    const open = e.target.closest("[data-open]");
    if (open) { e.preventDefault(); openDiagram(open.dataset.open); }
    const canvas = e.target.closest("[data-canvas]");
    if (canvas) {
      e.preventDefault();
      const srcEl = document.getElementById(canvas.dataset.canvas);
      openCanvas(canvas.dataset.title || "Diagrama", srcEl?.textContent || "", canvas.dataset.title);
    }
    if (e.target.closest("[data-close]")) closeOverlay();
    if (e.target.closest("[data-expand]")) { e.preventDefault(); toggleExpand(); }
    if (e.target.closest("[data-dl]")) { e.preventDefault(); downloadOpen(); }
    if (e.target.closest("[data-dl-flow]")) {
      e.preventDefault();
      downloadText("ARQUITECTURA.md", flowMd || "# Arquitectura\\n");
    }
    const z = e.target.closest("[data-zoom]");
    if (z) {
      e.preventDefault();
      const k = z.dataset.zoom;
      if (k === "in") stage.s = Math.min(4, stage.s * 1.2);
      if (k === "out") stage.s = Math.max(0.25, stage.s / 1.2);
      if (k === "fit") { stage.s = 1; stage.x = 24; stage.y = 24; }
      applyZoom();
    }
  });
  window.addEventListener("input", (e) => {
    if (e.target && e.target.id === "q") applySearch();
    if (e.target && e.target.id === "notes-q") {
      const reader = document.getElementById("notes-reader");
      const q = String(e.target.value || "").trim();
      if (!q) noteSearchLeaveAsked = false;
      if (q && reader && !reader.hidden && (!noteDirty() || !noteSearchLeaveAsked)) {
        noteSearchLeaveAsked = noteDirty();
        if (!backToNoteList()) return;
      }
      renderNoteCards();
    }
    if (e.target && e.target.id === "note-ed") {
      const msg = document.getElementById("note-msg");
      if (noteDirty() && msg) msg.textContent = "Sin guardar";
      clearTimeout(notePreviewTimer);
      notePreviewTimer = setTimeout(paintNotePreview, 180);
    }
  });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.target && e.target.id === "notes-group-new") {
      e.preventDefault();
      createNoteGroup();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && e.target && (e.target.id === "note-title-modal-input" || e.target.id === "note-title-modal-group")) {
      e.preventDefault();
      document.getElementById("note-title-modal-save")?.click();
      return;
    }
    if (e.key === "Enter" && e.target && (e.target.id === "note-title" || e.target.id === "note-group" || (e.target.matches && (e.target.matches("[data-note-title-input]") || e.target.matches("[data-note-group-input]"))))) {
      e.preventDefault();
      if (e.target.id === "note-title" || e.target.id === "note-group") {
        const open = document.getElementById("note-dl");
        saveNoteTitle((open && open.dataset.slug) || "", (document.getElementById("note-title") || {}).value || "", (document.getElementById("note-group") || {}).value || "");
      } else {
        const card = e.target.closest(".note-card");
        const save = card ? card.querySelector("[data-note-title-save]") : null;
        const title = card ? card.querySelector("[data-note-title-input]") : null;
        const group = card ? card.querySelector("[data-note-group-input]") : null;
        saveNoteTitle((save && save.dataset.noteTitleSave) || "", title ? title.value : "", group ? group.value : "");
      }
      return;
    }
    if (e.key === "Enter" && e.target && e.target.id === "q" && typeof window.afnSqlFindNext === "function") {
      e.preventDefault();
      window.afnSqlFindNext(e.shiftKey ? "prev" : "next");
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      const titleModal = document.getElementById("note-title-modal");
      if (titleModal && !titleModal.hidden) {
        e.preventDefault();
        document.getElementById("note-title-modal-save")?.click();
        return;
      }
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s" && document.getElementById("notes-reader") && !document.getElementById("notes-reader").hidden) {
      e.preventDefault();
      if (document.activeElement && document.activeElement.id === "note-title") {
        const open = document.getElementById("note-dl");
        saveNoteTitle((open && open.dataset.slug) || "", (document.getElementById("note-title") || {}).value || "", (document.getElementById("note-group") || {}).value || "");
        return;
      }
      saveOpenNote();
    }
    if (e.key === "Escape") {
      const titleModal = document.getElementById("note-title-modal");
      if (titleModal && !titleModal.hidden) { closeNoteTitleModal(); return; }
      if (document.body.classList.contains("note-max")) { setNoteMax(false); return; }
      closeOverlay();
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k" && document.activeElement?.tagName !== "TEXTAREA") {
      e.preventDefault();
      document.getElementById("q")?.focus();
    }
    const typing = document.activeElement?.tagName === "INPUT" || document.activeElement?.tagName === "TEXTAREA";
    if (e.key === "/" && !typing) {
      e.preventDefault();
      document.getElementById("q")?.focus();
    }
  });
  const stageEl = () => document.getElementById("ov-stage");
  window.addEventListener("wheel", (e) => {
    const box = stageEl();
    if (!box || document.getElementById("overlay").hidden) return;
    if (!box.contains(e.target)) return;
    e.preventDefault();
    const next = e.deltaY < 0 ? stage.s * 1.08 : stage.s / 1.08;
    stage.s = Math.min(4, Math.max(0.2, next));
    applyZoom();
  }, { passive: false });
  window.addEventListener("pointerdown", (e) => {
    const box = stageEl();
    if (!box || document.getElementById("overlay").hidden || !box.contains(e.target)) return;
    if (e.target.closest("button")) return;
    stage.drag = true;
    stage.px = e.clientX - stage.x;
    stage.py = e.clientY - stage.y;
    box.setPointerCapture?.(e.pointerId);
  });
  window.addEventListener("pointermove", (e) => {
    if (!stage.drag) return;
    stage.x = e.clientX - stage.px;
    stage.y = e.clientY - stage.py;
    applyZoom();
  });
  window.addEventListener("pointerup", () => { stage.drag = false; });
  window.addEventListener("hashchange", () => {
    const h = location.hash.replace("#", "");
    if (h.startsWith("d-")) openDiagram(h.slice(2));
    else if (h.startsWith("n-")) {
      const parsed = parseNoteHash(h);
      showNote(parsed.slug, parsed.file);
    }
    else if (h) showView(h);
  });
  const boot = location.hash.replace("#", "") || "carpetas";
  if (boot.startsWith("d-")) openDiagram(boot.slice(2));
  else if (boot.startsWith("n-")) {
    const parsed = parseNoteHash(boot);
    showNote(parsed.slug, parsed.file);
  }
  else showView(["carpetas","inicio","readme","datos","origenes","esquema","sql","comparar","editor","mapa","diagramas","capas","howto","cerebro","reglas","notas","skills","extract"].includes(boot) ? boot : "carpetas");
${workbenchScript()}
${textEditorScript()}
${compareScript()}
${skillsScript()}
${extractScript()}
${projectBarScript()}
${mapPickerScript()}
</script>
<style>
  :root {
    --bg:#0b0f16; --panel:#141c27; --ink:#f4f7fb; --muted:#93a4b8;
    --acc:#5eead4; --acc2:#93c5fd; --line:#243044; --warn:#fbbf24;
    --ok:#34d399; --bar:#0e141c;
  }
  * { box-sizing:border-box; }
  [hidden] { display:none !important; }
  html,body { margin:0; height:100%; background:var(--bg); color:var(--ink); font:15px/1.5 "Segoe UI",system-ui,sans-serif; }
  body.notes-on { overflow:hidden; }
  @media (max-width:1440px) {
    body.note-reading .app { grid-template-columns:minmax(0,1fr); }
    body.note-reading aside { display:none; }
  }
  body.note-max { overflow:hidden; }
  body.note-max .app { grid-template-columns:minmax(0,1fr); }
  body.note-max aside, body.note-max #afn-project, body.note-max .notes-tools, body.note-max .note-tree, body.note-max .note-titlebar, body.note-max .note-filebar, body.note-max .note-foot, body.note-max .note-max-fab { display:none !important; }
  body.note-max #notes-reader:not([hidden]) { position:fixed; inset:0; z-index:60; background:#1e1e1e; }
  .note-max-bar { display:flex; align-items:center; gap:.7rem; padding:.45rem .8rem; background:#101820; border-bottom:1px solid var(--line); flex-shrink:0; }
  .note-max-bar[hidden] { display:none !important; }
  .note-max-bar strong { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:.95rem; }
  body.note-max .note-preview .vscode-md, body.note-max #note-article.vscode-md { font-size:17px; line-height:1.65; padding:1.25rem max(1.25rem, calc((100vw - 860px) / 2)) 3rem; }
  .app { display:grid; grid-template-columns:240px minmax(0,1fr); min-height:100%; height:100%; }
  body.notes-on .app { height:100vh; max-height:100vh; overflow:hidden; grid-template-rows:minmax(0,1fr); }
  body.notes-on .app > div, body.notes-on aside { min-height:0; max-height:100%; overflow:hidden; }
  body.notes-on aside { overflow:auto; }
  .app > div { min-width:0; height:100%; display:flex; flex-direction:column; overflow:hidden; }
  aside { background:var(--bar); border-right:1px solid var(--line); padding:0; display:flex; flex-direction:column; }
  .brand { padding:1.15rem 1.1rem .9rem; border-bottom:1px solid var(--line); }
  .brand .mark { font-size:.68rem; letter-spacing:.16em; text-transform:uppercase; color:var(--acc); font-weight:700; }
  .brand h1 { font-size:1.08rem; margin:.25rem 0 0; font-weight:650; }
  .brand .ws { font-size:.75rem; color:var(--muted); word-break:break-all; margin:.35rem 0 0; }
  .search-box { padding:.85rem 1rem 0; }
  #q { width:100%; margin:0 0 .45rem; padding:.55rem .7rem; border-radius:8px; border:1px solid var(--line); background:#0c1118; color:var(--ink); font:inherit; }
  #q:focus { outline:1px solid var(--acc); border-color:var(--acc); }
  #q-count, #q-empty { font-size:.72rem; color:var(--muted); margin:0 0 .45rem; padding:0 1rem; }
  nav { display:flex; flex-direction:column; gap:2px; padding:.4rem .7rem 1rem; }
  nav button { text-align:left; background:transparent; border:0; color:var(--muted); padding:.55rem .7rem; border-radius:8px; cursor:pointer; font:inherit; }
  nav button.on, nav button:hover { background:#1a2533; color:var(--ink); }
  .stat { font-size:.72rem; color:var(--muted); padding:0 1.1rem 1.2rem; margin-top:auto; word-break:break-all; }
  .top { display:flex; align-items:center; justify-content:space-between; gap:1rem; padding:1rem 1.6rem .5rem; border-bottom:1px solid var(--line); }
  .badge { font-size:.72rem; letter-spacing:.04em; text-transform:uppercase; padding:.28rem .55rem; border-radius:999px; border:1px solid var(--line); color:var(--muted); }
  .badge.ok { color:var(--ok); border-color:#14532d; background:#052e16; }
  .badge.warn { color:var(--warn); border-color:#713f12; background:#1c1406; }
  main { padding:1.2rem 1.7rem 3.2rem; overflow:auto; min-width:0; min-height:0; flex:1; display:flex; flex-direction:column; }
  main.sql-focus { padding:.4rem .65rem .45rem; }
  h1,h2 { margin:0 0 .4rem; letter-spacing:-.02em; }
  h2 { font-size:1.32rem; }
  .lead { color:var(--muted); margin:0 0 1rem; max-width:70ch; }
  .hero { display:grid; grid-template-columns:repeat(auto-fit,minmax(168px,1fr)); gap:.7rem; margin-bottom:1.3rem; }
  .hero button, .tile, .diagram-card { background:var(--panel); border:1px solid var(--line); border-radius:12px; padding:1rem; text-align:left; color:inherit; cursor:pointer; font:inherit; display:flex; flex-direction:column; gap:.32rem; }
  .hero button:hover, .diagram-card:hover, .tile:hover { border-color:var(--acc); }
  .k { font-size:.68rem; text-transform:uppercase; letter-spacing:.1em; color:var(--acc); }
  .cta { color:var(--acc2); font-size:.8rem; margin-top:.35rem; }
  .muted { color:var(--muted); font-size:.82rem; }
  .grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(200px,1fr)); gap:.7rem; }
  .toolbar { display:flex; gap:.45rem; flex-wrap:wrap; margin:0 0 .9rem; }
  .btn { background:#1a2533; border:1px solid var(--line); color:var(--ink); border-radius:8px; padding:.45rem .8rem; font:inherit; cursor:pointer; }
  .btn.on { border-color:var(--acc); color:var(--acc); }
  #flow-src, #layers-src, #e2e-src, #flow-md { display:none; }
  .empty { background:var(--panel); border:1px dashed var(--line); border-radius:12px; padding:1rem 1.1rem; color:var(--muted); }
  table { width:100%; border-collapse:collapse; font-size:.86rem; }
  th,td { padding:.55rem .45rem; border-bottom:1px solid var(--line); text-align:left; vertical-align:top; }
  th { color:var(--muted); font-weight:600; font-size:.72rem; text-transform:uppercase; letter-spacing:.06em; }
  .tag { display:inline-block; font-size:.68rem; padding:.12rem .4rem; border-radius:999px; background:#12352f; color:var(--acc); }
  ul,ol { margin:.2rem 0 1rem; padding-left:1.2rem; }
  li { margin:.35rem 0; }
  code { color:#f5d58a; font-size:.85rem; }
  .article { background:var(--panel); border:1px solid var(--line); border-radius:14px; padding:1.35rem 1.5rem 1.8rem; max-width:980px; }
  .article h1 { font-size:1.45rem; margin:0 0 .75rem; }
  .article h2 { font-size:1.08rem; margin:1.4rem 0 .5rem; color:var(--acc); text-transform:none; letter-spacing:0; }
  .article h3 { font-size:.95rem; margin:1rem 0 .4rem; color:var(--acc2); text-transform:none; letter-spacing:0; }
  .article p { margin:0 0 .7rem; color:#d7e0ea; }
  .article a { color:var(--acc2); }
  .article hr { border:0; border-top:1px solid var(--line); margin:1rem 0; }
  .article blockquote { margin:0 0 .9rem; padding:.15rem 0 .15rem .85rem; border-left:3px solid var(--acc); color:var(--muted); }
  .article pre.md-pre { background:#0b1016; border:1px solid var(--line); border-radius:10px; padding:.85rem 1rem; overflow:auto; margin:0 0 1rem; }
  .article pre.md-pre code { color:#e7eef6; font-size:.82rem; white-space:pre; }
  section[data-view="notas"]:not([hidden]) { flex:1 1 0; min-height:0; max-height:100%; overflow:hidden; display:flex; flex-direction:column; }
  main.notes-on { padding:0; overflow:hidden; flex:1 1 0; min-height:0; max-height:100%; }
  main.notes-on > #afn-project {
    order:8; margin:0; max-width:none; flex-shrink:0;
    display:flex; flex-wrap:wrap; align-items:center; gap:.35rem .55rem;
    padding:.4rem .7rem; border-radius:0; border-left:0; border-right:0; border-bottom:0;
  }
  main.notes-on #afn-project > p.muted:first-child,
  main.notes-on #afn-port-lead,
  main.notes-on .afn-pick-ico,
  main.notes-on .afn-pick-copy p,
  main.notes-on #afn-catalog { display:none !important; }
  main.notes-on #afn-project-root,
  main.notes-on #afn-project-msg {
    margin:0; flex:1 1 10rem; min-width:0; font-size:.75rem;
    white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
  }
  main.notes-on #afn-project > .toolbar { margin:0; }
  main.notes-on .afn-pick { flex:1 1 auto; margin:0; padding:0; border:0; background:transparent; gap:.4rem; border-radius:0; }
  main.notes-on .afn-pick-copy { min-width:0; flex:0 1 auto; }
  main.notes-on .afn-pick-copy strong { font-size:.82rem; max-width:14rem; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  main.notes-on .btn { padding:.32rem .65rem; }
  #notes-list { flex:1; min-height:0; overflow:auto; padding:.75rem 1rem 1rem; display:flex; flex-direction:column; }
  .notes-tools { flex-shrink:0; padding:.55rem .8rem .5rem; border-bottom:1px solid var(--line); background:linear-gradient(180deg,#121a24 0%,#0e141c 100%); }
  .notes-tools-top { display:flex; align-items:center; gap:.8rem; margin:0 0 .4rem; }
  .notes-tools-top h2 { margin:0; font-size:1.05rem; letter-spacing:-.02em; }
  .notes-tools-top p { display:none; }
  main.note-focus .notes-tools-top, main.note-focus .notes-groups-bar { display:none; }
  main.note-focus .notes-tools { padding:.35rem .65rem; }
  main.note-focus .notes-search span { position:absolute; width:1px; height:1px; overflow:hidden; clip:rect(0 0 0 0); }
  main.note-focus #notes-q-hint { margin:.2rem 0 0; }
  main.note-focus #notes-q-hint:empty { display:none; }
  .notes-tools-actions { margin-left:auto; display:flex; align-items:center; gap:.45rem; }
  #notes-sync { margin:0; }
  .notes-search { display:flex; flex-direction:column; align-items:stretch; gap:.28rem; width:100%; min-width:0; }
  .notes-search span { margin:0; font-size:.68rem; letter-spacing:.1em; text-transform:uppercase; color:var(--acc); font-weight:700; }
  #notes-q, #notes-group-new, #note-title, #note-group, .note-card-edit input { width:100%; margin:0; padding:.62rem .75rem; border-radius:10px; border:1px solid #314258; background:#0c1118; color:var(--ink); font:inherit; font-size:.98rem; }
  #notes-q:focus, #notes-group-new:focus, #note-title:focus, #note-group:focus, .note-card-edit input:focus { outline:1px solid var(--acc); border-color:var(--acc); }
  #notes-q-hint { margin:.4rem 0 0; min-height:1.1em; }
  .notes-groups-bar { display:flex; flex-wrap:wrap; align-items:center; gap:.55rem; margin-top:.7rem; }
  #notes-groups { display:flex; flex-wrap:wrap; gap:.4rem; flex:1 1 16rem; }
  .note-filter { border:1px solid #314258; background:#101820; color:var(--muted); border-radius:999px; padding:.28rem .7rem; cursor:pointer; font:inherit; font-size:.8rem; }
  .note-filter span { color:var(--acc2); margin-left:.2rem; }
  .note-filter.on, .note-filter:hover { color:var(--ink); border-color:var(--acc); background:#12352f; }
  .notes-group-create { display:flex; gap:.4rem; flex:1 1 16rem; min-width:14rem; }
  .notes-group-create input { flex:1; width:auto; }
  #notes-grid.note-board { grid-template-columns:repeat(auto-fill,minmax(260px,1fr)); gap:.6rem; align-items:stretch; }
  .note-card { gap:.45rem; padding:.75rem; border-radius:14px; border:1px solid #2c3c52; background:linear-gradient(180deg,#1a2433 0%,#141c27 100%); box-shadow:0 8px 18px rgba(0,0,0,.16); cursor:default; }
  .note-card:hover { border-color:#3d5c78; }
  .note-card-top { display:flex; flex-wrap:wrap; gap:.35rem; }
  .note-pill { display:inline-flex; align-items:center; font-size:.68rem; letter-spacing:.08em; text-transform:uppercase; color:var(--acc); background:#12352f; border-radius:999px; padding:.16rem .5rem; }
  .note-pill.group { color:#dbeafe; background:#1e3a5f; }
  .note-pill.quiet { color:var(--muted); background:#1a2330; }
  .note-card-edit { display:flex; flex-direction:column; gap:.35rem; padding:.45rem .5rem; border:1px solid #243246; border-radius:10px; background:#0e1520; }
  .note-card-edit label { display:flex; flex-direction:column; gap:.16rem; min-width:0; font-size:.66rem; letter-spacing:.08em; text-transform:uppercase; color:var(--muted); }
  .note-title-field input { font-size:.92rem; }
  .note-excerpt { color:#d5deea; font-size:.86rem; line-height:1.35; display:-webkit-box; -webkit-line-clamp:3; -webkit-box-orient:vertical; overflow:hidden; }
  .note-card-row, .note-titlebar-row { display:grid; grid-template-columns:minmax(0,1fr) auto; gap:.45rem; align-items:end; }
  .note-card-edit .btn, .note-titlebar .btn { height:2.05rem; white-space:nowrap; padding:.28rem .6rem; }
  .note-open { background:transparent; border:0; padding:.15rem 0 0; margin:0; color:inherit; font:inherit; text-align:left; cursor:pointer; display:flex; flex-direction:column; gap:.28rem; width:100%; }
  .note-open strong { font-size:1.05rem; letter-spacing:-.02em; }
  .note-open:hover .cta { text-decoration:underline; }
  .note-titlebar { display:grid; grid-template-columns:minmax(0,1.5fr) minmax(0,1fr); gap:.4rem; align-items:end; padding:.4rem .6rem; border-bottom:1px solid var(--line); background:#101820; flex-shrink:0; }
  .note-titlebar label { display:flex; flex-direction:column; gap:.16rem; min-width:0; margin:0; font-size:.66rem; letter-spacing:.08em; text-transform:uppercase; color:var(--muted); }
  #note-title { font-size:.95rem; padding:.4rem .6rem; }
  .note-titlebar-row { display:grid; grid-template-columns:minmax(0,1fr) auto auto; gap:.35rem; align-items:end; }
  .note-max-fab { position:absolute; top:.55rem; right:.7rem; z-index:2; background:#252526; border:1px solid #454545; color:#f3f3f3; border-radius:8px; padding:.32rem .7rem; font:inherit; cursor:pointer; }
  .note-max-fab:hover { border-color:var(--acc); color:var(--acc); }
  @media (max-width:1100px) {
    .note-titlebar { grid-template-columns:minmax(0,1fr); }
  }
  @media (max-width:720px) {
    .notes-group-create { grid-template-columns:1fr; display:grid; }
    .notes-tools-actions { margin-left:0; }
    .notes-tools-top { flex-wrap:wrap; }
  }
  #notes-reader:not([hidden]) { flex:1 1 0; min-height:0; display:flex; flex-direction:row; overflow:hidden; }
  .note-main { flex:1; min-width:0; min-height:0; display:flex; flex-direction:column; overflow:hidden; }
  .note-tree { width:280px; flex:0 0 280px; min-height:0; display:flex; flex-direction:column; overflow:hidden; border-right:1px solid #2b2b2b; background:#181818; color:#cccccc; }
  .note-tree.is-collapsed { width:36px; flex-basis:36px; }
  .note-tree.is-collapsed .note-tree-body, .note-tree.is-collapsed .note-tree-title { display:none; }
  .note-tree-bar { display:flex; align-items:center; gap:.35rem; height:35px; padding:0 .45rem 0 .7rem; flex-shrink:0; border-bottom:1px solid #2b2b2b; }
  .note-tree.is-collapsed .note-tree-bar { justify-content:center; padding:0; }
  .note-tree-title { font:11px/1 "Segoe UI", system-ui, sans-serif; letter-spacing:.08em; text-transform:uppercase; color:#bbbbbb; }
  .note-tree-toggle { margin-left:auto; width:22px; height:22px; border:0; border-radius:4px; background:transparent; color:#cccccc; cursor:pointer; font:16px/1 "Segoe UI", system-ui, sans-serif; }
  .note-tree.is-collapsed .note-tree-toggle { margin-left:0; }
  .note-tree-toggle:hover { background:#2a2d2e; }
  .note-tree-body { flex:1; min-height:0; overflow:auto; padding:.25rem 0 .6rem; }
  .note-branch { min-width:0; }
  .note-dir { padding-left:12px; }
  .note-dir-btn, .note-file { display:flex; align-items:center; gap:.4rem; width:100%; min-width:0; min-height:28px; padding:0 .7rem 0 .55rem; border:0; background:transparent; color:#cccccc; text-align:left; cursor:pointer; font:13px/28px "Segoe UI", system-ui, sans-serif; }
  .note-dir-btn:hover, .note-file:hover { background:#2a2d2e; }
  .note-file.on { background:#04395e; color:#ffffff; }
  .note-dir-btn .chev { flex:0 0 auto; width:.85rem; color:#c5c5c5; font-size:10px; }
  .note-label { flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .note-ext { flex:0 0 auto; color:#8d8d8d; font-size:12px; }
  .note-file.on .note-ext { color:#d6d6d6; }
  .note-title-field input[readonly] { cursor:pointer; }
  .note-title-field input[readonly]:hover { border-color:var(--acc); }
  .note-title-modal { position:fixed; inset:0; z-index:70; background:rgba(7,11,16,.72); display:flex; align-items:center; justify-content:center; padding:1.2rem; }
  .note-title-modal[hidden] { display:none; }
  .note-title-sheet { width:min(680px,100%); max-height:min(90vh,760px); overflow:auto; background:#111827; border:1px solid #314258; border-radius:16px; box-shadow:0 24px 80px rgba(0,0,0,.5); display:flex; flex-direction:column; }
  .note-title-head { display:flex; justify-content:space-between; gap:1rem; align-items:flex-start; padding:1rem 1.15rem .85rem; border-bottom:1px solid var(--line); }
  .note-title-head h3 { margin:.15rem 0 0; font-size:1.2rem; }
  .note-title-head .k { margin:0; }
  .note-title-body { display:flex; flex-direction:column; gap:.75rem; padding:1rem 1.15rem 1.15rem; }
  .note-title-body label { display:flex; flex-direction:column; gap:.28rem; font-size:.66rem; letter-spacing:.08em; text-transform:uppercase; color:var(--muted); }
  #note-title-modal-input { width:100%; min-height:8.5rem; resize:vertical; margin:0; padding:.85rem .95rem; border-radius:12px; border:1px solid #314258; background:#0c1118; color:var(--ink); font:inherit; font-size:1.2rem; line-height:1.45; text-transform:none; letter-spacing:0; }
  #note-title-modal-input:focus, #note-title-modal-group:focus { outline:1px solid var(--acc); border-color:var(--acc); }
  #note-title-modal-group { width:100%; margin:0; padding:.62rem .75rem; border-radius:10px; border:1px solid #314258; background:#0c1118; color:var(--ink); font:inherit; font-size:1rem; text-transform:none; letter-spacing:0; }
  .note-title-facts { display:grid; gap:.45rem; margin:0; padding:.75rem .85rem; border:1px solid #243246; border-radius:12px; background:#0e1520; }
  .note-title-facts div { display:grid; grid-template-columns:6.2rem minmax(0,1fr); gap:.45rem; align-items:start; }
  .note-title-facts dt { margin:0; color:var(--muted); font-size:.68rem; letter-spacing:.08em; text-transform:uppercase; }
  .note-title-facts dd { margin:0; overflow-wrap:anywhere; white-space:pre-wrap; color:var(--ink); font-size:.92rem; text-transform:none; letter-spacing:0; }
  .note-title-actions { display:flex; flex-wrap:wrap; gap:.45rem; }
  .note-tip { position:fixed; z-index:80; max-width:min(560px, calc(100vw - 16px)); padding:.45rem .6rem; border:1px solid #454545; border-radius:6px; background:#252526; color:#f3f3f3; box-shadow:0 8px 24px rgba(0,0,0,.45); font:13px/1.4 "Segoe UI", system-ui, sans-serif; white-space:normal; overflow-wrap:anywhere; pointer-events:none; }
  @media (max-width:900px) {
    #notes-reader:not([hidden]) { flex-direction:column; }
    .note-tree { width:auto; flex:0 0 auto; max-height:38vh; border-right:0; border-bottom:1px solid #2b2b2b; }
    .note-tree.is-collapsed { width:auto; flex-basis:auto; max-height:36px; }
  }
  main.note-focus { padding:0; }
  #note-toc, #note-gallery { display:none !important; }
  .note-filebar { display:flex; gap:.35rem; flex-wrap:nowrap; overflow-x:auto; align-items:flex-end; padding:.45rem .65rem 0; border-bottom:1px solid var(--line); background:#10161e; flex-shrink:0; }
  .note-filebar .btn { white-space:nowrap; border-radius:8px 8px 0 0; border-bottom-color:transparent; }
  .note-filebar .btn.on { background:#1e1e1e; border-color:var(--acc); color:var(--ink); }
  .note-foot { display:flex; flex-wrap:wrap; gap:.35rem; align-items:center; padding:.4rem .65rem; border-top:1px solid var(--line); background:#0e141c; flex-shrink:0; }
  .note-foot .muted { margin:0; }
  #note-msg { flex:1 1 8rem; min-width:6rem; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .note-split { display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1fr); grid-template-rows:minmax(0,1fr); gap:.7rem; min-height:0; flex:1 1 0; padding:.45rem .55rem; overflow:hidden; }
  .note-split.mode-edit { grid-template-columns:minmax(0,1fr); }
  .note-split.mode-edit .note-preview { display:none; }
  .note-split.mode-view { grid-template-columns:minmax(0,1fr); }
  .note-split.mode-view .note-edit { display:none; }
  .note-edit, .note-preview { min-width:0; min-height:0; height:100%; overflow:hidden; display:flex; flex-direction:column; }
  .note-edit .te-wrap { height:100%; min-height:0; }
  .note-edit .sql-code { min-height:0; }
  .sql-hl .md-h { color:#569cd6; }
  .sql-hl .md-code { color:#ce9178; }
  .sql-hl .md-bq { color:#6a9955; }
  .sql-hl .md-b { color:#d7ba7d; font-weight:700; }
  .note-preview { position:relative; overflow:auto; background:#1e1e1e; border:0; border-radius:0; }
  .note-preview .vscode-md { background:#1e1e1e; color:#d4d4d4; border:0; border-radius:0; max-width:none; min-height:0; font:14px/22px "Segoe WPC", "Segoe UI", system-ui, sans-serif; padding:1em 26px 2rem; }
  .note-preview .vscode-md h1,
  .note-preview .vscode-md h2,
  .note-preview .vscode-md h3,
  .note-preview .vscode-md h4 { color:#569cd6; letter-spacing:0; text-transform:none; font-weight:600; line-height:1.25; margin-top:24px; margin-bottom:16px; }
  .note-preview .vscode-md p,
  .note-preview .vscode-md li { color:#d4d4d4; letter-spacing:0; text-transform:none; }
  .note-preview .vscode-md h1 { font-size:2em; margin-top:0; padding-bottom:.3em; border-bottom:1px solid #454545; }
  .note-preview .vscode-md h2 { font-size:1.5em; padding-bottom:.3em; border-bottom:1px solid #454545; }
  .note-preview .vscode-md h3 { font-size:1.25em; border:0; }
  .note-preview .vscode-md h4 { font-size:1em; border:0; }
  .note-preview .vscode-md p { margin:0 0 16px; }
  .note-preview .vscode-md strong { color:#569cd6; font-weight:700; }
  .note-preview .vscode-md em { color:#ce9178; font-style:italic; }
  .note-preview .vscode-md a { color:#3794ff; text-decoration:none; }
  .note-preview .vscode-md a:hover { text-decoration:underline; }
  .note-preview .vscode-md li::marker { color:#569cd6; }
  .note-preview .vscode-md code { font-family:Consolas,"Cascadia Mono",ui-monospace,monospace; font-size:1em; line-height:1.357em; color:#d7ba7d; background:#2d2d2d; padding:.1em .35em; border-radius:3px; }
  .note-preview .vscode-md pre.md-pre { background:#1e1e1e; border:1px solid #454545; border-radius:3px; padding:0 0 12px; margin:0 0 16px; overflow:auto; }
  .note-preview .vscode-md .md-lang { display:block; padding:4px 12px; background:#252526; color:#9cdcfe; border-bottom:1px solid #454545; font:12px/1.4 "Segoe UI", system-ui, sans-serif; text-transform:lowercase; }
  .note-preview .vscode-md pre.md-pre code { display:block; background:none; color:#d4d4d4; padding:12px 16px 0; white-space:pre; font-family:Consolas,"Cascadia Mono",ui-monospace,monospace; font-size:13px; line-height:1.45; border-radius:0; }
  .note-preview .vscode-md .tok-kw { color:#569cd6; }
  .note-preview .vscode-md .tok-str { color:#ce9178; }
  .note-preview .vscode-md .tok-cmt { color:#6a9955; font-style:italic; }
  .note-preview .vscode-md .tok-num { color:#b5cea8; }
  .note-preview .vscode-md blockquote { margin:0 0 16px; padding:0 16px 0 10px; border-left:5px solid #007acc; background:rgba(127,127,127,.12); border-radius:2px; color:#d4d4d4; }
  .note-preview .vscode-md .doc-table th { color:#569cd6; text-transform:none; letter-spacing:0; font-size:14px; border-bottom:1px solid rgba(255,255,255,.69); }
  .note-preview .vscode-md .doc-table td { color:#d4d4d4; border-top:1px solid rgba(255,255,255,.18); }
  .note-preview .vscode-md hr { border:0; height:1px; border-bottom:1px solid #454545; }
  #note-frame { flex:1; width:100%; min-height:0; border:1px solid var(--line); border-radius:12px; background:#fff; }
  #notes-reader.binary .note-split { display:none; }
  .note-gallery { display:flex; gap:.45rem; overflow-x:auto; padding:.45rem .65rem; border-bottom:1px solid var(--line); background:#0e141c; flex-shrink:0; }
  .note-gallery[hidden] { display:none !important; }
  .note-gallery .note-thumb, .note-gallery .note-chip { display:flex; flex-direction:column; gap:.25rem; align-items:flex-start; background:#161d27; border:1px solid var(--line); border-radius:8px; color:var(--ink); cursor:pointer; padding:.35rem; font:inherit; text-align:left; }
  .note-gallery .note-thumb img { width:112px; height:78px; object-fit:cover; border-radius:4px; background:#111; }
  .note-gallery .note-chip { justify-content:center; min-width:7rem; min-height:78px; }
  .note-gallery span { font-size:.75rem; max-width:140px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  #note-binary { flex:1; min-height:0; display:flex; flex-direction:column; gap:.6rem; padding:.7rem .8rem; }
  #note-binary[hidden] { display:none !important; }
  #note-pdf, #note-img { flex:1; width:100%; min-height:0; border:1px solid var(--line); border-radius:12px; background:#111; }
  #note-img { object-fit:contain; }
  #note-img[hidden], #note-pdf[hidden], #note-binary-hint[hidden] { display:none !important; }
  .note-preview .vscode-md img { max-width:100%; height:auto; border-radius:6px; }
  #note-article.vscode-md { background:#1e1e1e; color:#d4d4d4; max-width:none; border:0; border-radius:0; font:14px/22px "Segoe WPC","Segoe UI",system-ui,sans-serif; }
  #note-article.vscode-md h1, #note-article.vscode-md h2, #note-article.vscode-md h3, #note-article.vscode-md h4 { color:#569cd6; text-transform:none; letter-spacing:0; font-weight:600; }
  #note-article.vscode-md p, #note-article.vscode-md li { color:#d4d4d4; text-transform:none; letter-spacing:0; }
  #note-article.vscode-md h1 { font-size:2em; border-bottom:1px solid #454545; }
  #note-article.vscode-md h2 { font-size:1.5em; border-bottom:1px solid #454545; }
  #note-article.vscode-md strong { color:#569cd6; }
  #note-article.vscode-md em { color:#ce9178; }
  #note-article.vscode-md a { color:#3794ff; }
  #note-article.vscode-md li::marker { color:#569cd6; }
  #note-article.vscode-md blockquote { color:#d4d4d4; border-left:5px solid #007acc; background:rgba(127,127,127,.12); }
  #note-article.vscode-md code { color:#d7ba7d; background:#2d2d2d; font-size:1em; }
  #note-article.vscode-md pre.md-pre { background:#1e1e1e; border:1px solid #454545; border-radius:3px; }
  #note-article.vscode-md pre.md-pre code { color:#d4d4d4; background:none; font-size:13px; }
  #note-article.vscode-md .md-lang { color:#9cdcfe; background:#252526; }
  #note-article.vscode-md .tok-kw { color:#569cd6; }
  #note-article.vscode-md .tok-str { color:#ce9178; }
  #note-article.vscode-md .tok-cmt { color:#6a9955; }
  #note-article.vscode-md .tok-num { color:#b5cea8; }
  #note-article.vscode-md th { color:#569cd6; text-transform:none; letter-spacing:0; font-size:14px; }
  @media (max-width:900px) { .note-split.mode-both { grid-template-columns:minmax(0,1fr); } }
  .table-wrap { overflow:auto; margin:0 0 1rem; }
  .doc-table { min-width:640px; }
  .canvas-wrap { background:#0b1016; border:1px solid var(--line); border-radius:12px; overflow:auto; min-height:420px; padding:1rem; }
  .canvas-wrap .mermaid { min-height:380px; overflow:visible; }
  .overlay { position:fixed; inset:0; background:#070b10; display:flex; flex-direction:column; z-index:30; }
  .overlay[hidden] { display:none; }
  .sheet { flex:1; display:flex; flex-direction:column; min-height:0; }
  .overlay.wide .sheet { width:100%; height:100%; max-height:none; border-radius:0; }
  .sheet-bar { display:flex; justify-content:space-between; gap:1rem; align-items:center; padding:.85rem 1.1rem; border-bottom:1px solid var(--line); background:#10161e; }
  .sheet-actions { display:flex; gap:.4rem; align-items:center; }
  .x { background:transparent; border:0; color:var(--muted); font-size:1.5rem; cursor:pointer; }
  #ov-stage { flex:1; overflow:hidden; cursor:grab; background:#0b1016; }
  #ov-stage:active { cursor:grabbing; }
  #ov-mermaid { min-height:100%; padding:1rem; }
  .sql-ed { width:100%; min-height:12rem; background:#0b1016; color:#e8eef5; border:1px solid var(--line); border-radius:10px; padding:.75rem .85rem; font:13px/1.45 Consolas,ui-monospace,monospace; tab-size:2; }
  .chk { display:block; padding:.28rem 0; }
  .origin-list { display:flex; flex-direction:column; gap:.35rem; margin:0 0 1rem; max-width:640px; }
  .origin-list .btn { text-align:left; }
  .chk input { margin-right:.4rem; }
  section[data-view="sql"].sql-ide:not([hidden]) { max-width:none; min-width:0; flex:1; min-height:0; display:flex; flex-direction:column; overflow:hidden; }
  .sql-head { display:flex; flex-wrap:wrap; gap:.4rem; align-items:center; margin:0 0 .4rem; flex-shrink:0; min-width:0; }
  .sql-head-title { font-size:.95rem; letter-spacing:-.02em; margin-right:.15rem; }
  .sql-head label { display:flex; align-items:center; gap:.35rem; font-size:.78rem; color:var(--muted); }
  .sql-head select, .sql-head input[type=number] { background:#0c1118; color:var(--ink); border:1px solid var(--line); border-radius:8px; padding:.32rem .45rem; font:inherit; }
  .sql-head input[type=number] { width:4.4rem; }
  .sql-head .btn { padding:.32rem .6rem; }
  .sql-head .btn-run { background:#14532d; border-color:#166534; color:#bbf7d0; font-weight:650; }
  .sql-head .btn-run:hover { border-color:var(--acc); }
  .sql-head #wb-sql-driver { font-size:.72rem; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:16rem; }
  .sql-export { display:flex; gap:.3rem; margin-left:.15rem; }
  .sql-tabs { display:flex; gap:.35rem; align-items:center; flex-shrink:0; margin:0 0 .35rem; }
  .sql-ide { position:relative; }
  .sql-cross { position:absolute; inset:0; z-index:24; display:flex; flex-direction:column; background:#0b1016; border:1px solid var(--line); border-radius:12px; overflow:hidden; }
  .sql-cross[hidden] { display:none !important; }
  .sql-cross-bar, .sql-cross-links { display:flex; flex-wrap:wrap; gap:.35rem; align-items:center; padding:.4rem .55rem; background:#121a24; border-bottom:1px solid var(--line); flex-shrink:0; }
  .sql-cross-links { background:#0e141c; }
  .sql-cross-links select { background:#0c1118; color:var(--ink); border:1px solid var(--line); border-radius:8px; padding:.28rem .4rem; font:12px Consolas,ui-monospace,monospace; max-width:11rem; }
  .sql-cross-grid { flex:1; min-height:0; display:grid; grid-template-columns:minmax(0,1.3fr) minmax(0,1fr) minmax(0,1fr) minmax(0,1fr); gap:.4rem; padding:.4rem; }
  .sql-cross-card { display:flex; flex-direction:column; min-width:0; min-height:0; border:1px solid var(--line); border-radius:12px; overflow:hidden; background:#101820; }
  .sql-cross-card.fs { position:fixed; inset:.4rem; z-index:70; }
  .sql-cross-card header { display:flex; gap:.35rem; align-items:center; padding:.35rem .5rem; background:#15202c; border-bottom:1px solid var(--line); font-size:.78rem; }
  .sql-cross-body { flex:1; min-height:0; overflow:auto; padding:.35rem; }
  .sql-cross-rec { margin:0 0 .35rem; padding:.4rem .5rem; border-radius:8px; white-space:pre-wrap; font:12px/1.45 Consolas,ui-monospace,monospace; }
  .sql-cross-rec.ok { background:#14301c; color:#bbf7d0; }
  .sql-cross-rec.miss { background:#3f1d1d; color:#fecaca; }
  .sql-cross-rec.info { background:#1e293b; color:#e2e8f0; }
  .sql-ide-split { display:grid; grid-template-rows:minmax(140px,55fr) 8px minmax(120px,45fr); flex:1; min-height:0; min-width:0; border:1px solid var(--line); border-radius:12px; overflow:hidden; background:#0b1016; }
  .sql-editor-wrap { display:flex; flex-direction:column; min-height:0; max-width:100%; min-width:0; overflow:hidden; }
  .sql-split-grip { cursor:ns-resize; background:#1a2533; touch-action:none; position:relative; }
  .sql-split-grip::after { content:""; position:absolute; left:50%; top:50%; width:2.6rem; height:3px; margin:-1.5px 0 0 -1.3rem; border-radius:2px; background:#64748b; }
  .sql-split-grip:hover, .sql-split-grip.on { background:#1d4ed8; }
  .sql-split-grip:hover::after, .sql-split-grip.on::after { background:#fff; }
  .sql-pane-bar { display:flex; align-items:center; gap:.35rem; padding:.28rem .55rem; background:#121a24; border-bottom:1px solid var(--line); font-size:.75rem; color:var(--muted); flex-shrink:0; }
  .sql-pos { color:#93c5fd; font:12px/1 Consolas,ui-monospace,monospace; }
  .sql-findbar { display:flex; gap:.35rem; align-items:center; padding:.3rem .5rem; background:#121a24; border-bottom:1px solid var(--line); flex-shrink:0; }
  .sql-findbar[hidden] { display:none !important; }
  .sql-findbar input { flex:1; min-width:8rem; background:#0c1118; color:var(--ink); border:1px solid var(--line); border-radius:8px; padding:.3rem .5rem; font:13px Consolas,ui-monospace,monospace; }
  .sql-code { display:grid; grid-template-columns:3.4rem minmax(0,1fr); flex:1; min-height:0; min-width:0; }
  .sql-stage { position:relative; min-width:0; min-height:0; overflow:hidden; background:#0b1016; }
  .sql-caretline { position:absolute; left:0; right:0; background:rgba(30,58,95,.45); pointer-events:none; z-index:0; }
  .sql-marks { position:absolute; inset:0; overflow:hidden; pointer-events:none; z-index:0; }
  .sql-mark { position:absolute; border-radius:2px; }
  .sql-mark.sel { background:rgba(38,79,120,.72); }
  .sql-mark.scope { background:rgba(37,99,235,.16); outline:1px solid rgba(96,165,250,.75); }
  .sql-mark.hit { background:rgba(234,179,8,.38); }
  .sql-mark.hit.on { background:rgba(245,158,11,.9); }
  .sql-findbar .btn.on { background:#1e3a5f; border-color:#60a5fa; color:#e0f2fe; }
  .sql-editor-wrap.fs, .sql-results.fs { position:fixed; inset:0; z-index:42; width:100vw; height:100vh; max-height:none; max-width:100vw; min-height:0; min-width:0; resize:none; border:0; border-radius:0; background:#0b1016; overflow:hidden; }
  .sql-gutter { background:#0e1620; color:#5b6b7e; font:13.5px/21px Consolas,"Cascadia Mono",ui-monospace,monospace; text-align:right; padding:.75rem .45rem 0; user-select:none; overflow:hidden; white-space:pre; }
  .sql-gutter .ln { display:block; }
  .sql-gutter .ln.on { color:#f8fafc; font-weight:700; }
  .sql-hl { position:absolute; inset:0; margin:0; z-index:1; pointer-events:none; overflow:auto; white-space:pre; tab-size:2; padding:.75rem .9rem; font:13.5px/21px Consolas,"Cascadia Mono",ui-monospace,monospace; color:#d6e4f0; background:transparent; font-variant-ligatures:none; }
  .sql-kw { color:#569cd6; }
  .sql-fn { color:#dcdcaa; }
  .sql-str { color:#ce9178; }
  .sql-num { color:#b5cea8; }
  .sql-cmt { color:#6a9955; font-style:italic; }
  .sql-id { color:#9cdcfe; }
  .sql-ac { position:absolute; left:.55rem; bottom:.4rem; z-index:4; min-width:14rem; max-width:28rem; max-height:11rem; overflow:auto; background:#111827; border:1px solid #334155; border-radius:8px; box-shadow:0 12px 40px rgba(0,0,0,.45); }
  .sql-ac[hidden] { display:none !important; }
  .sql-ac button { display:block; width:100%; text-align:left; background:transparent; border:0; color:#e5e7eb; padding:.35rem .65rem; font:13px Consolas,ui-monospace,monospace; cursor:pointer; }
  .sql-ac button.on, .sql-ac button:hover { background:#1e3a5f; }
  #wb-sql-ed.sql-ed { position:absolute; inset:0; z-index:2; min-height:0; min-width:0; max-width:100%; width:100%; height:100%; border:0; border-radius:0; resize:none; overflow:auto; padding:.75rem .9rem; font:13.5px/21px Consolas,"Cascadia Mono",ui-monospace,monospace; color:transparent; caret-color:#f8fafc; background:transparent; outline:none; white-space:pre; tab-size:2; font-variant-ligatures:none; }
  #wb-sql-ed.sql-ed::selection { background:rgba(37,99,235,.55); color:transparent; }
  .sql-results { display:flex; flex-direction:column; min-height:0; min-width:0; max-width:100%; overflow:hidden; background:#101820; }
  .sql-statusbar { display:flex; justify-content:space-between; gap:1rem; align-items:center; padding:.4rem .75rem; background:#0e141c; border-bottom:1px solid var(--line); font:12px/1.4 Consolas,ui-monospace,monospace; color:var(--muted); }
  .sql-rowbar { display:flex; flex-wrap:wrap; gap:.35rem; align-items:center; padding:.35rem .65rem; background:#121a24; border-bottom:1px solid var(--line); }
  .sql-rowbar .btn { padding:.28rem .55rem; font-size:.78rem; }
  .sql-ico { min-width:2rem; }
  .sql-grid-wrap { overflow-x:auto; overflow-y:auto; flex:1; min-height:0; min-width:0; max-width:100%; margin:0; scrollbar-width:thin; scrollbar-color:#5b6b7e #0e141c; }
  .sql-grid-wrap::-webkit-scrollbar { width:12px; height:12px; }
  .sql-grid-wrap::-webkit-scrollbar-thumb { background:#3d5166; border-radius:8px; }
  .sql-grid-wrap::-webkit-scrollbar-track, .sql-grid-wrap::-webkit-scrollbar-corner { background:#0e141c; }
  #wb-sql-grid { width:max-content; min-width:100%; max-width:none; font:12.5px/1.4 Consolas,"Cascadia Mono",ui-monospace,monospace; }
  #wb-sql-grid th { position:sticky; top:0; background:#15202c; z-index:1; white-space:nowrap; text-transform:none; letter-spacing:0; font-size:.78rem; }
  .sql-json-pane { display:flex; flex-direction:column; flex:1; min-height:0; min-width:0; }
  .sql-json-pane[hidden] { display:none !important; }
  .sql-json-find { display:flex; gap:.35rem; align-items:center; padding:.35rem .65rem; border-bottom:1px solid var(--line); background:#121a24; }
  .sql-json-find input { flex:1; min-width:8rem; background:#0c1118; color:var(--ink); border:1px solid var(--line); border-radius:8px; padding:.35rem .55rem; font:13px Consolas,ui-monospace,monospace; }
  .sql-json-body { margin:0; flex:1; min-height:0; overflow:auto; padding:.85rem 1rem; white-space:pre; word-break:break-word; font:12.5px/1.45 Consolas,ui-monospace,monospace; color:#e5e7eb; scrollbar-width:thin; scrollbar-color:#5b6b7e #0e141c; }
  .sql-json-body mark.sql-hit { background:#854d0e; color:#fef9c3; border-radius:2px; }
  .sql-json-body mark.sql-hit.on { background:#f59e0b; color:#111827; }
  #wb-sql-grid td { white-space:nowrap; max-width:28rem; overflow:hidden; text-overflow:ellipsis; }
  #wb-sql-grid td.sql-ck, #wb-sql-grid th.sql-ck, #wb-sql-grid td.sql-lupa, #wb-sql-grid th.sql-lupa { width:2.1rem; text-align:center; padding:.25rem .35rem; }
  #wb-sql-grid td.sql-val { cursor:copy; }
  #wb-sql-grid tbody tr { cursor:pointer; }
  #wb-sql-grid tbody tr:hover td { background:#1a2533; }
  #wb-sql-grid tbody tr.on td { background:#1e3a5f; }
${compareCss()}
${textEditorCss()}
${skillsCss()}
${extractCss()}
${projectBarCss()}
  .sql-lupa-btn { display:inline-flex; align-items:center; justify-content:center; width:1.7rem; height:1.7rem; border:1px solid #2a4a6a; background:#16324a; color:#7dd3fc; border-radius:6px; cursor:pointer; }
  .sql-lupa-btn:hover, .sql-lupa-btn.on { background:#2563eb; border-color:#3b82f6; color:#fff; }
  .sql-inspect { border-top:1px solid var(--line); background:#0b1016; height:250px; min-height:200px; max-height:40vh; display:flex; flex-direction:column; flex-shrink:0; }
  .sql-inspect[hidden] { display:none; }
  .sql-inspect.fs { position:fixed; inset:0; z-index:50; height:100%; max-height:none; min-height:0; border:0; background:#0b1016; }
  .sql-inspect-bar { display:flex; flex-wrap:wrap; gap:.35rem; align-items:center; padding:.4rem .65rem; background:#111827; border-bottom:1px solid var(--line); font-size:.78rem; }
  .sql-inspect-spacer { flex:1; }
  .sql-inspect-body { margin:0; padding:.85rem 1rem; overflow:auto; flex:1; font:13px/1.55 Consolas,"Cascadia Mono",ui-monospace,monospace; color:#e5e7eb; white-space:pre-wrap; word-break:break-word; background:#0b1016; }
  .sql-inspect .btn.on { background:#2563eb; border-color:#2563eb; color:#fff; }
  .script-panel { background:var(--panel); border:1px solid var(--line); border-radius:16px; padding:1rem 1.05rem 1.1rem; margin:0 0 1.2rem; }
  .script-form { display:flex; flex-wrap:wrap; gap:.7rem; align-items:flex-end; margin-top:.85rem; }
  .script-form label { display:flex; flex-direction:column; gap:.28rem; font-size:.72rem; letter-spacing:.04em; text-transform:uppercase; color:var(--muted); min-width:12rem; }
  .script-form input, .script-form select { text-transform:none; letter-spacing:0; font:inherit; color:var(--ink); background:#0c1118; border:1px solid var(--line); border-radius:8px; padding:.5rem .65rem; }
  .script-grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(240px,1fr)); gap:.7rem; }
  .script-item { background:var(--panel); border:1px solid var(--line); border-radius:14px; padding:.9rem 1rem; display:flex; flex-direction:column; gap:.35rem; }
  .script-item:hover { border-color:var(--acc); }
  .script-item strong { font-size:1rem; }
  .script-item .script-actions { display:flex; gap:.4rem; margin-top:.45rem; }
  .script-args-sheet { width:min(560px,100%); height:auto; }
  .script-args-body { padding:0 1.15rem 1.15rem; display:flex; flex-direction:column; gap:.75rem; }
  .script-param-list { display:flex; flex-direction:column; gap:.45rem; max-height:280px; overflow:auto; }
  .script-param-row { display:grid; grid-template-columns:minmax(7rem,1fr) minmax(9rem,1.4fr) auto; gap:.45rem; align-items:center; }
  .script-param-row input { font:13px/1.4 Consolas,ui-monospace,monospace; color:var(--ink); background:#0c1118; border:1px solid var(--line); border-radius:8px; padding:.5rem .65rem; width:100%; box-sizing:border-box; }
  .script-error { margin:.55rem .7rem 0; padding:.75rem .9rem; border-radius:10px; background:#3f1d1d; border:1px solid #7f1d1d; color:#fecaca; white-space:pre-wrap; word-break:break-word; font:12.5px/1.45 Consolas,ui-monospace,monospace; max-height:240px; overflow:auto; }
  .script-error[hidden] { display:none; }
  .fav-modal { position:fixed; inset:0; z-index:55; background:rgba(7,11,16,.72); display:flex; align-items:center; justify-content:center; padding:1.2rem; }
  .fav-modal[hidden] { display:none; }
  .fav-sheet { width:min(980px,100%); height:min(680px,90vh); background:#111827; border:1px solid var(--line); border-radius:16px; display:flex; flex-direction:column; box-shadow:0 24px 80px rgba(0,0,0,.5); overflow:hidden; }
  #wb-sql-fav-modal { padding:0; align-items:stretch; }
  #wb-sql-fav-modal .fav-sheet { width:100%; height:100%; max-width:none; max-height:none; border-radius:0; }
  .fav-head { display:flex; justify-content:space-between; gap:1rem; align-items:flex-start; padding:1rem 1.15rem; border-bottom:1px solid var(--line); }
  .fav-head h3 { margin:.15rem 0 .25rem; font-size:1.15rem; }
  .fav-head .k { margin:0; }
  .fav-tools { display:flex; gap:.55rem; align-items:center; padding:.45rem .75rem; border-bottom:1px solid var(--line); flex-shrink:0; }
  .fav-tools input { flex:1; background:#0c1118; color:var(--ink); border:1px solid var(--line); border-radius:8px; padding:.45rem .65rem; font:inherit; }
  .fav-body { display:grid; grid-template-columns:minmax(240px,340px) minmax(0,1fr); min-height:0; flex:1; }
  .fav-list { min-height:0; overflow-x:hidden; overflow-y:auto; border-right:1px solid var(--line); padding:.45rem; display:flex; flex-direction:column; gap:.35rem; scrollbar-width:thin; scrollbar-color:#5b6b7e #0e141c; }
  .fav-list::-webkit-scrollbar { width:12px; }
  .fav-list::-webkit-scrollbar-thumb { background:#3d5166; border-radius:8px; }
  .fav-list::-webkit-scrollbar-track { background:#0e141c; }
  .fav-item { text-align:left; background:#0c1118; border:1px solid var(--line); color:var(--ink); border-radius:10px; padding:.55rem .7rem; cursor:pointer; font:inherit; }
  .fav-item.on, .fav-item:hover { border-color:var(--acc); background:#1e3a5f; }
  .fav-item small { display:block; color:var(--muted); margin-top:.2rem; font-size:.72rem; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .fav-preview { display:flex; flex-direction:column; min-width:0; min-height:0; }
  .fav-preview-bar { display:flex; flex-wrap:wrap; gap:.35rem; align-items:center; padding:.55rem .75rem; border-bottom:1px solid var(--line); font-size:.82rem; }
  .fav-preview-sql { margin:0; padding:1rem 1.1rem; overflow:auto; flex:1; font:13px/1.55 Consolas,"Cascadia Mono",ui-monospace,monospace; color:#e5e7eb; white-space:pre; background:#0b1016; }
  .fav-code { display:grid; grid-template-columns:3.4rem minmax(0,1fr); flex:1; min-height:0; min-width:0; background:#0b1016; }
  .fav-code .sql-stage { position:relative; min-width:0; min-height:0; overflow:hidden; background:#0b1016; }
  .fav-code .sql-gutter { overflow:hidden; }
  #wb-sql-fav-ed.sql-ed { position:absolute; inset:0; z-index:2; min-height:0; width:100%; height:100%; border:0; border-radius:0; resize:none; overflow:auto; padding:.75rem .9rem; font:13.5px/21px Consolas,"Cascadia Mono",ui-monospace,monospace; color:transparent; caret-color:#f8fafc; background:transparent; outline:none; white-space:pre; tab-size:2; font-variant-ligatures:none; }
  #wb-sql-fav-ed.sql-ed::selection { background:rgba(37,99,235,.55); color:transparent; }
  .fav-read { display:grid; grid-template-columns:3.4rem minmax(0,1fr); flex:1; min-height:0; overflow:auto; background:#0b1016; scrollbar-width:thin; scrollbar-color:#5b6b7e #0e141c; }
  .fav-read::-webkit-scrollbar { width:12px; height:12px; }
  .fav-read::-webkit-scrollbar-thumb { background:#3d5166; border-radius:8px; }
  .fav-read .sql-gutter { overflow:visible; min-height:100%; }
  .fav-read .sql-hl { position:static; inset:auto; overflow:visible; height:auto; min-height:100%; }
  @media (max-width:760px) { .fav-body { grid-template-columns:1fr; } .fav-list { max-height:34vh; border-right:0; border-bottom:1px solid var(--line); } }
</style>
</head>
<body data-afn-version="${esc(FLOW_GENERATOR_VERSION)}">
<div class="app">
  <aside>
    <div class="brand">
      <div class="mark">AFN context · v${esc(FLOW_GENERATOR_VERSION)}</div>
      <h1>Arquitectura y cerebro</h1>
      <p class="ws">${esc(wsName)}</p>
      <p id="wb-ver" class="muted" style="margin:.35rem 0 0;font-size:.72rem">Cargando…</p>
    </div>
    <div class="search-box">
      <label for="q" class="muted" style="display:block;font-size:.68rem;margin:0 0 .3rem;letter-spacing:.08em;text-transform:uppercase">Buscar</label>
      <input id="q" type="search" placeholder="Proyecto, ruta, diagrama…" autocomplete="off"/>
    </div>
    <p id="q-count" class="muted"></p>
    <p id="q-empty" hidden>Sin coincidencias. Probá otro término.</p>
    <nav>
      <button type="button" data-go="carpetas">Carpetas</button>
      <button type="button" data-go="readme">Inicio</button>
      <button type="button" data-go="datos">Datos${hasDatos ? ' (listo)' : ''}</button>
${workbenchNavButtons()}
      <button type="button" data-go="notas">Notas (${notes.length})</button>
      <button type="button" data-go="inicio">Resumen</button>
      <button type="button" data-go="mapa">Mapa (${projects.length})</button>
      <button type="button" data-go="diagramas">Diagramas (${diagrams.length})</button>
      <button type="button" data-go="capas">Capas y E2E</button>
      <button type="button" data-go="howto">Cómo se trabaja</button>
      <button type="button" data-go="cerebro">Memoria</button>
      <button type="button" data-go="reglas">Reglas (${assets.length})</button>
${skillsNavButton()}
${extractNavButton()}
    </nav>
    <p class="stat">${esc(root)}${ignorePaths.length ? `<br>ignorados: ${esc(ignorePaths.join(', '))}` : ''}</p>
  </aside>
  <div>
    <div class="top">
      <span class="badge ${verified ? 'ok' : 'warn'}">${verified ? 'Arquitectura verificada' : 'Pendiente de evidencia LLM'}</span>
      <span class="muted">v${esc(FLOW_GENERATOR_VERSION)} · ${projects.length} proyectos · ${rels.length} conexiones · ${hasReadme ? 'documento listo' : 'sin documento'}</span>
    </div>
    <main>
${projectBarHtml()}
    <section data-view="carpetas">
      <h2>Carpetas del mapa</h2>
      <p class="lead">Marcá qué carpetas entran. Descubrir solo corre si lo pedís.</p>
      ${mapPickerHtml()}
    </section>
    <section data-view="readme" hidden>
      <h2>Inicio</h2>
      <p class="lead">Documento de arquitectura del producto: contexto, contenedores, comunicación, flujo, rutas y esquemas. Archivo: <code>ARQUITECTURA.md</code>.</p>
      <div class="toolbar">
        <button type="button" class="btn" data-dl-flow>Descargar ARQUITECTURA.md</button>
      </div>
      <article id="readme-article" class="article" data-q="arquitectura readme nombres rutas endpoints flujo contenedores esquemas">${readmeHtml}</article>
    </section>
    <section data-view="datos" hidden>
      <h2>Tablas y procedimientos</h2>
      <p class="lead">Varios repos pueden tener varias fuentes. Catálogo: <code>.afn/db-connections.json</code>. Esquema vivo: <code>.afn/diagrams/datos.md</code>.</p>
      ${originsHtml}
      <article id="datos-article" class="article" data-q="tablas procedimientos esquema sql mongo pa stored">${datosHtml}</article>
    </section>
${workbenchSections()}
${compareSection()}
${textEditorSection()}
    <section data-view="notas" hidden>
      <div class="notes-tools">
        <div class="notes-tools-top">
          <div>
            <h2>Notas</h2>
            <p class="muted">Buscá por título y, si no aparece, dentro del texto. El grupo es opcional.</p>
          </div>
          <div class="notes-tools-actions">
            <button type="button" class="btn" id="notes-refresh">Actualizar</button>
            <span id="notes-sync" class="muted"></span>
          </div>
        </div>
        <label class="notes-search">
          <span>Buscar notas</span>
          <input id="notes-q" type="search" placeholder="Escribí el título. Si no aparece, se busca dentro del texto." autocomplete="off"/>
        </label>
        <p id="notes-q-hint" class="muted"></p>
        <div class="notes-groups-bar">
          <div id="notes-groups">
            <button type="button" class="note-filter on" data-note-group-filter="*">Todas <span>${notes.length}</span></button>
            <button type="button" class="note-filter" data-note-group-filter="__none__">Sin grupo <span>${ungroupedCount}</span></button>
            ${noteGroupNames.map((name) => `<button type="button" class="note-filter" data-note-group-filter="${esc(name)}">${esc(name)} <span>${notes.filter((n) => n.group === name).length}</span></button>`).join('')}
          </div>
          <div class="notes-group-create">
            <input id="notes-group-new" type="text" maxlength="40" placeholder="Nuevo grupo, por ejemplo BANCO" autocomplete="off"/>
            <button type="button" class="btn" id="notes-group-add">Crear grupo</button>
          </div>
        </div>
        <datalist id="note-group-list">${noteGroupNames.map((name) => `<option value="${esc(name)}"></option>`).join('')}</datalist>
      </div>
      <div id="notes-list">
        <div id="notes-grid" class="grid note-board">${noteCards}</div>
      </div>
      <div id="notes-reader" hidden>
        <div id="note-tree" class="note-tree"></div>
        <div class="note-main">
        <div id="note-max-bar" class="note-max-bar" hidden>
          <strong id="note-max-title">Nota</strong>
          <button type="button" class="btn" id="note-max-exit">Cerrar ampliación</button>
        </div>
        <div class="note-titlebar">
          <label class="note-title-field">Editar título<input id="note-title" type="text" maxlength="160" readonly autocomplete="off" placeholder="Título para encontrar la nota"/></label>
          <div class="note-titlebar-row">
            <label>Grupo<input id="note-group" type="text" maxlength="40" list="note-group-list" autocomplete="off" placeholder="Sin grupo"/></label>
            <button type="button" class="btn" id="note-title-save">Guardar</button>
            <button type="button" class="btn" id="note-max" data-note-max>Ampliar</button>
          </div>
        </div>
        <div id="note-toc" class="note-filebar"></div>
        <div id="note-gallery" class="note-gallery" hidden></div>
        <div id="note-split" class="note-split mode-view">
          <div class="note-edit">
            ${textEditorHtml('note', 'Editor', 'Seleccioná y Ctrl+D suma la siguiente igual. Ctrl+F busca. Ctrl+S guarda.')}
          </div>
          <div class="note-preview">
            <button type="button" class="note-max-fab" data-note-max>Ampliar</button>
            <article id="note-article" class="article vscode-md"></article>
            <iframe id="note-frame" title="Vista HTML" sandbox="allow-scripts" hidden></iframe>
          </div>
        </div>
        <div id="note-binary" hidden>
          <p id="note-binary-name" style="margin:0"></p>
          <p id="note-binary-hint" class="muted" style="margin:0">Este archivo se descarga tal cual está en la carpeta. Usá Descargar.</p>
          <img id="note-img" alt="" hidden>
          <iframe id="note-pdf" title="PDF" hidden></iframe>
        </div>
        <div class="note-foot">
          <button type="button" class="btn" data-note-back>← Volver</button>
          <span id="note-kind" class="tag" data-kind="markdown">Markdown</span>
          <button type="button" class="btn" data-note-mode="both">Editar y vista</button>
          <button type="button" class="btn" data-note-mode="edit">Solo texto</button>
          <button type="button" class="btn on" data-note-mode="view">Solo vista</button>
          <button type="button" class="btn" id="note-save">Guardar</button>
          <button type="button" class="btn" id="note-dl" data-dl-note>Descargar</button>
          <button type="button" class="btn" id="note-script" hidden>Asociar a Scripts</button>
          <span id="note-crumb" class="muted"></span>
          <span id="note-status" class="muted"></span>
          <span id="note-msg" class="muted"></span>
        </div>
        </div>
      </div>
    </section>
    <section data-view="inicio" hidden>
      <h2>Resumen</h2>
      <p class="lead">Accesos a cada parte del workspace y los puertos que hay en disco.</p>
      <div class="hero">
        <button type="button" data-go="readme" data-q="arquitectura readme rutas endpoints flujo nombres"><span class="k">Inicio</span><strong>Arquitectura</strong><span class="muted">${hasReadme ? 'Abrir documento' : 'Todavía vacío'}</span></button>
        <button type="button" data-go="datos" data-q="tablas procedimientos esquema sql mongo datos pa"><span class="k">BD</span><strong>Tablas y PAs</strong><span class="muted">${hasDatos ? 'Esquema vivo' : 'Listar desde Kiro'}</span></button>
        <button type="button" data-go="origenes" data-q="origenes db-connections json conexiones"><span class="k">Orígenes</span><strong>Editar conexiones</strong><span class="muted">db-connections.json</span></button>
        <button type="button" data-go="esquema" data-q="elegir tablas procedimientos pa tables-config"><span class="k">Elegir</span><strong>Tablas / PAs</strong><span class="muted">Solo lo del flujo</span></button>
        <button type="button" data-go="sql" data-q="sql consulta select editor"><span class="k">SQL</span><strong>Editor SELECT</strong><span class="muted">Como Reportes BD</span></button>
        <button type="button" data-go="notas" data-q="notas wiki tareas entregas readme listo aprobado"><span class="k">Wiki</span><strong>${notes.length} entregas</strong><span class="muted">README por tarea</span></button>
        <button type="button" data-go="mapa" data-q="mapa proyectos conexiones flujo"><span class="k">Mapa</span><strong>${projects.length} proyectos</strong><span class="muted">${rels.length} conexiones</span></button>
        <button type="button" data-go="diagramas" data-q="diagramas mapas flujo componentes"><span class="k">Diagramas</span><strong>${diagrams.length} mapas</strong><span class="muted">Pantalla completa + zoom</span></button>
        <button type="button" data-go="capas" data-q="capas presentación api datos e2e trazabilidad"><span class="k">Capas</span><strong>Presentación · API · datos</strong><span class="muted">Quién llama qué</span></button>
        <button type="button" data-go="howto" data-q="local test desarrollar probar feature"><span class="k">Local / test</span><strong>Cómo agregar y probar</strong><span class="muted">Qué se toca y qué no</span></button>
        <button type="button" data-go="cerebro" data-q="memoria cerebro sesiones hechos"><span class="k">Memoria</span><strong>${lastSess ? esc(lastSess.goal || 'Sesión') : 'Sin sesiones'}</strong><span class="muted">${obs.length} hechos recientes</span></button>
        <button type="button" data-go="reglas" data-q="kiro copilot steering skills reglas"><span class="k">Kiro · Copilot</span><strong>${assets.length} reglas / skills</strong><span class="muted">Asociadas al workspace</span></button>
        <button type="button" data-go="skills" data-q="skills kiro editar flujo caja"><span class="k">Skills</span><strong>Abrir y editar</strong><span class="muted">Reutilizar sin tokens</span></button>
        <button type="button" data-go="extract" data-q="pdf excel imagen markdown textos"><span class="k">Textos</span><strong>PDF, Excel, imagen</strong><span class="muted">Siempre a .md</span></button>
      </div>
      <h3>Puertos con evidencia</h3>
      <table>
        <thead><tr><th>Proyecto</th><th>Puerto</th><th>Fuente</th><th>Stack</th></tr></thead>
        <tbody>${portRows || '<tr><td colspan="4" class="muted">Sin componentes.</td></tr>'}</tbody>
      </table>
    </section>
    <section data-view="mapa" hidden>
      <h2>Cómo se conectan</h2>
      <p class="lead">Contenedores del workspace. Las carpetas se eligen en el primer ítem del menú. Ampliar abre el diagrama a pantalla completa (zoom con rueda, arrastrar para mover).</p>
      <div class="toolbar">
        <button type="button" class="btn" data-canvas="flow-src" data-title="Cómo se conectan">Ampliar diagrama</button>
        <button type="button" class="btn" data-dl-flow>Descargar ARQUITECTURA.md</button>
      </div>
      <div class="grid">${projCards || '<div class="empty">Corrê bootstrap desde el workspace del producto.</div>'}</div>
      <div class="canvas-wrap" style="margin-top:1rem">
        <div id="flow-mermaid" class="mermaid"></div>
      </div>
      <pre id="flow-src">${esc(flowMermaid(projects, rels, flow))}</pre>
    </section>
    <section data-view="capas" hidden>
      <h2>Capas y trazabilidad</h2>
      <p class="lead">Presentación, API, datos, cloud. Ampliar para verlo usable.</p>
      <div class="toolbar">
        <button type="button" class="btn" data-canvas="layers-src" data-title="Capas">Ampliar diagrama</button>
        <button type="button" class="btn" data-dl-flow>Descargar ARQUITECTURA.md</button>
      </div>
      <div class="canvas-wrap">
        <div id="layers-mermaid" class="mermaid"></div>
      </div>
      <pre id="layers-src">${esc(flow ? buildLayersMermaid(flow) : flowMermaid(projects, rels))}</pre>
    </section>
    <section data-view="howto" hidden>
      <h2>Cómo se desarrolla y se prueba</h2>
      <p class="lead">Inferido de manifiestos y scripts.</p>
      ${(flow?.how?.addFeature || []).map((x) => `<p>${esc(x)}</p>`).join('') || '<p class="muted">Generá el mapa (bootstrap) para ver esta guía.</p>'}
      <h3>Se toca</h3>
      <ul>${(flow?.how?.touch || []).map((x) => `<li>${esc(x)}</li>`).join('') || '<li class="muted">—</li>'}</ul>
      <h3>Qué no</h3>
      <ul>${(flow?.how?.ignore || []).map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
      <h3>Local</h3>
      <ul>${(flow?.how?.local || []).map((x) => `<li><code>${esc(x)}</code></li>`).join('') || '<li class="muted">Sin scripts dev en los manifiestos.</li>'}</ul>
      <h3>Probar un flujo</h3>
      <ul>${(flow?.how?.test || []).map((x) => `<li><code>${esc(x)}</code></li>`).join('')}</ul>
      <div class="toolbar" style="margin-top:1rem">
        <button type="button" class="btn" data-canvas="e2e-src" data-title="Flujo E2E">Ampliar E2E</button>
      </div>
      <div class="canvas-wrap">
        <div id="e2e-mermaid" class="mermaid"></div>
      </div>
      <pre id="e2e-src">${esc(flow ? buildE2eMermaid(flow) : '')}</pre>
    </section>
    <section data-view="diagramas" hidden>
      <h2>Diagramas</h2>
      <p class="lead">Clic = pantalla completa. Rueda para zoom, arrastrar para mover, + / − / encajar.</p>
      <div class="hero">${diagramCards}</div>
    </section>
    <section data-view="cerebro" hidden>
      <h2>Qué se ha trabajado</h2>
      <p class="lead">Diario del cerebro (<code>.afn/memory/cerebro.json</code>). Decisiones, no el chat entero.</p>
      <h3>Sesiones</h3>
      <ul>${sessHtml}</ul>
      <h3>Hechos</h3>
      <ul>${obsHtml}</ul>
      ${memoryMd ? `<h3>MEMORY.md</h3><pre class="muted" style="white-space:pre-wrap">${esc(memoryMd.slice(0, 1800))}</pre>` : ''}
      ${contextSafe ? `<h3>context.json (redactado)</h3><pre class="muted" style="white-space:pre-wrap">${esc(JSON.stringify(contextSafe, null, 2).slice(0, 1800))}</pre>` : ''}
    </section>
${skillsSection()}
${extractSection()}
    <section data-view="reglas" hidden>
      <h2>Steering, skills e instrucciones</h2>
      <p class="lead">Kiro, Copilot (.github), Cursor y AFN.</p>
      <table>
        <thead><tr><th>Origen</th><th>Nombre</th><th>Asociado a</th><th>Ruta</th></tr></thead>
        <tbody>${assetRows}</tbody>
      </table>
    </section>
    </main>
  </div>
</div>
<div id="overlay" class="overlay" hidden>
  <div class="sheet">
    <div class="sheet-bar">
      <div>
        <h2 id="ov-title">Diagrama</h2>
        <p id="ov-meta" class="muted"></p>
      </div>
      <div class="sheet-actions">
        <button type="button" class="btn" data-zoom="out">−</button>
        <button type="button" class="btn" data-zoom="in">+</button>
        <button type="button" class="btn" data-zoom="fit">Encajar</button>
        <button type="button" class="btn" data-expand>Ampliar</button>
        <button type="button" class="btn" data-dl>Descargar .md</button>
        <button type="button" class="x" data-close aria-label="Cerrar">×</button>
      </div>
    </div>
    <div id="ov-stage">
      <div id="ov-mermaid" class="mermaid"></div>
    </div>
  </div>
</div>
<script type="application/json" id="diagrams-data">${payload.replace(/</g, '\\u003c')}</script>
<script type="application/json" id="notes-data">${notesPayload.replace(/</g, '\\u003c')}</script>
<script type="application/json" id="note-groups-data">${noteGroupsPayload.replace(/</g, '\\u003c')}</script>
<script type="text/plain" id="flow-md">${esc(flowMd || '')}</script>
<div id="note-title-modal" class="note-title-modal" hidden>
  <div class="note-title-sheet" role="dialog" aria-modal="true" aria-labelledby="note-title-modal-h">
    <div class="note-title-head">
      <div>
        <p class="k">Nota AFN</p>
        <h3 id="note-title-modal-h">Editar título</h3>
      </div>
      <button type="button" class="x" data-note-title-close aria-label="Cerrar">×</button>
    </div>
    <div class="note-title-body">
      <label>Título<textarea id="note-title-modal-input" maxlength="160" placeholder="Título para encontrar la nota"></textarea></label>
      <label>Grupo<input id="note-title-modal-group" type="text" maxlength="40" list="note-group-list" autocomplete="off" placeholder="Sin grupo"/></label>
      <dl class="note-title-facts">
        <div><dt>Estado</dt><dd id="note-title-modal-status"></dd></div>
        <div><dt>Ruta</dt><dd id="note-title-modal-rel"></dd></div>
        <div><dt>Actualizada</dt><dd id="note-title-modal-when"></dd></div>
        <div><dt>Archivos</dt><dd id="note-title-modal-files"></dd></div>
        <div><dt>Texto</dt><dd id="note-title-modal-preview"></dd></div>
      </dl>
      <p id="note-title-modal-msg" class="muted" style="margin:0">El título se edita completo acá. El grupo es opcional.</p>
      <div class="note-title-actions">
        <button type="button" class="btn" id="note-title-modal-save">Guardar título</button>
        <button type="button" class="btn" id="note-title-modal-open">Abrir nota</button>
      </div>
    </div>
  </div>
</div>
</body>
</html>
`;
}

function openInBrowser(fileAbs, hash = '') {
  const url = `${pathToFileURL(fileAbs).href}${hash}`;
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
    return true;
  } catch {
    return false;
  }
}

function openUrl(url) {
  const target = String(url || '').trim();
  if (!target) return false;
  try {
    if (process.platform === 'win32') {
      spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-WindowStyle',
          'Hidden',
          '-Command',
          `Start-Process -FilePath ${JSON.stringify(target)}`,
        ],
        { detached: true, stdio: 'ignore', windowsHide: true },
      ).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [target], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [target], { detached: true, stdio: 'ignore' }).unref();
    }
    return true;
  } catch {
    return false;
  }
}

export function writeDashboard(root, opts = {}) {
  const data = collectDashboard(root);
  const html = buildHtml(data);
  const outDir = afnPath(root, '_tmp');
  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, 'dashboard.html');
  fs.writeFileSync(file, html, 'utf8');
  const hash = opts.slug ? `#d-${opts.slug}` : '#carpetas';
  const shouldOpen = opts.open !== false;
  let opened = false;
  let url = `${pathToFileURL(file).href}${hash}`;
  if (shouldOpen && opts.serve === false) {
    opened = openInBrowser(file, hash);
  }
  return {
    ok: true,
    file,
    url,
    opened,
    root: data.root,
    projects: data.projects.length,
    observations: data.cerebro.observations.length,
    diagrams: data.diagrams.length,
    assets: data.assets.length,
    notes: data.notes.length,
    readme: Boolean(String(data.flowMd || '').trim()),
    hint: opened
      ? 'Dashboard abierto. Para editar orígenes y SQL usá el servidor local (afn_dashboard).'
      : `Abrí: ${file}`,
  };
}

/** Abre el dashboard en http://127.0.0.1 (editar JSON, elegir tablas/PAs, SQL). */
export async function openDashboard(root, opts = {}) {
  const written = writeDashboard(root, { open: false, slug: opts.slug });
  if (opts.open === false) return written;
  const { startDashboardServer, dashboardPublicUrl } = await import('./dashboard-server.js');
  let hash = '#carpetas';
  if (opts.hash) hash = String(opts.hash).startsWith('#') ? String(opts.hash) : `#${opts.hash}`;
  else if (opts.slug) hash = `#d-${opts.slug}`;
  const info = await startDashboardServer(root, { port: opts.port });
  const url = dashboardPublicUrl(info, hash);
  const opened = opts.browser === false ? false : openUrl(url);
  return {
    ...written,
    url,
    opened,
    server: true,
    reused: info.reused === true,
    port: info.port,
    version: FLOW_GENERATOR_VERSION,
    hint: `Dashboard v${FLOW_GENERATOR_VERSION} en ${url} — CLI sin tokens: node …/index.js dashboard. Si dice «archivo local» no es esta URL.`,
  };
}

export { collectDashboard, buildHtml, flowMermaid };
