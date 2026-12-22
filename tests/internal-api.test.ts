// The finance app's API: token check, op routing and a few real writes against a temporary database.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterAll, describe, expect, it, vi } from 'vitest';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kadjoe-internal-'));
process.env.KADJOE_SITE_DATA_DIR = dir;
process.env.KADJOE_SITE_MIGRATIONS_DIR = path.resolve('drizzle');
process.env.SITE_ADMIN_TOKEN = 'test-token';

afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const auth = { authorization: 'Bearer test-token' };
const ctx = (op: string) => ({ params: Promise.resolve({ op }) });
const get = async (op: string, qs = '', headers: Record<string, string> = auth) => {
  const { GET } = await import('@/app/api/internal/[op]/route');
  return GET(new Request(`http://x/api/internal/${op}${qs}`, { headers }), ctx(op));
};
const post = async (op: string, body: unknown, headers: Record<string, string> = auth) => {
  const { POST } = await import('@/app/api/internal/[op]/route');
  const isForm = body instanceof FormData;
  return POST(new Request(`http://x/api/internal/${op}`, {
    method: 'POST', headers: isForm ? headers : { ...headers, 'content-type': 'application/json' }, body: isForm ? body : JSON.stringify(body),
  }), ctx(op));
};

const project = (name: string) => ({
  name, category: 'residential', typeLabel: null, location: 'Jakarta', year: '2026', service: null, inHouse: false,
  description: null, status: 'draft', featured: false, sortDate: '2026-10-01', designers: [], photographers: [],
});

describe('internal api', () => {
  it('rejects a missing, wrong or empty token', async () => {
    expect((await get('overview', '', {})).status).toBe(401);
    expect((await get('overview', '', { authorization: 'Bearer wrong' })).status).toBe(401);
    process.env.SITE_ADMIN_TOKEN = '';
    expect((await get('overview', '', { authorization: 'Bearer ' })).status).toBe(401);
    process.env.SITE_ADMIN_TOKEN = 'test-token';
    expect((await get('overview')).status).toBe(200);
  });

  it('404s an unknown op', async () => {
    expect((await get('nope')).status).toBe(404);
    expect((await post('nope', {})).status).toBe(404);
  });

  it('a failed instagram.sync is instagram_unreachable, not failed', async () => {
    const r = await post('instagram.sync', {});
    expect(r.ok).toBe(false);
    expect((await r.json()).code).toBe('instagram_unreachable');
  });

  it('instagram.get lists the latest checks, as the old Instagram page did', async () => {
    const j = await (await get('instagram.get')).json();
    expect(j).toHaveProperty('lastSyncAt');
    expect(Array.isArray(j.runs)).toBe(true);
  });

  it('refuses an invalid project and saves a valid one', async () => {
    const r = await post('project.save', { id: null, input: project('') });
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ ok: false, code: 'invalid' });

    const ok = await post('project.save', { id: null, input: project('Rumah Uji') });
    expect(ok.status).toBe(200);
    const body = await ok.json();
    expect(body.ok).toBe(true);
    expect(body.id).toBeTruthy();
    const list = await (await get('projects.list', '?q=Uji')).json();
    expect(list.map((p: { id: string }) => p.id)).toContain(body.id);
    expect(await (await get('overview')).json()).toMatchObject({ drafts: 1, published: 0, igPending: 0, photos: 0, hero: 0, igConnected: false, igLastRun: null });
  });

  it('reports a taken instagram handle as duplicate_handle', async () => {
    const mk = (name: string) => ({ id: null, input: { name, kind: 'design', instagram: 'same.handle', website: '' } });
    expect((await post('partner.save', mk('Studio A'))).status).toBe(200);
    const r = await post('partner.save', mk('Studio B'));
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ ok: false, code: 'duplicate_handle' });
  });

  it('uploads a photograph by multipart', async () => {
    const created = await (await post('project.save', { id: null, input: project('Rumah Foto') })).json();
    const jpeg = await sharp({ create: { width: 10, height: 10, channels: 3, background: '#c33' } }).jpeg().toBuffer();
    const form = new FormData();
    form.set('projectId', created.id);
    form.append('files', new File([new Uint8Array(jpeg)], 'a.jpg', { type: 'image/jpeg' }));
    const r = await post('photos.upload', form);
    expect(await r.json()).toMatchObject({ ok: true, added: 1, skipped: 0 });
    const got = await (await get('project.get', `?id=${created.id}`)).json();
    expect(got.photos).toHaveLength(1);
    expect((await get('project.get', '?id=missing')).status).toBe(404);
  });

  it('a preview profile embeds its photos smaller than the printed one', async () => {
    const created = await (await post('project.save', { id: null, input: project('Rumah Pratinjau') })).json();
    const jpeg = await sharp({ create: { width: 2400, height: 1600, channels: 3, background: '#3a7' } }).jpeg().toBuffer();
    const form = new FormData();
    form.set('projectId', created.id);
    form.append('files', new File([new Uint8Array(jpeg)], 'b.jpg', { type: 'image/jpeg' }));
    await post('photos.upload', form);
    const { buildModel } = await import('@/server/profile/build');
    const cfg = { title: 'Portfolio', groups: [{ category: 'residential' as const, projectIds: [created.id] }], sections: { about: false, services: false, clients: false, contact: false }, coverMediaId: null };
    const full = await buildModel(cfg);
    const preview = await buildModel(cfg, { preview: true });
    // The first photo of a project prints 1600 px wide; the preview takes 40% of that, from the fast encoder ("f").
    expect(path.basename(full.groups[0].projects[0].photos[0].file)).toBe('p1600.jpg');
    expect(path.basename(preview.groups[0].projects[0].photos[0].file)).toBe('p640f.jpg');
  });

  it("a project's chosen photos print in their order, three to a page, on as many pages as they fill", async () => {
    const created = await (await post('project.save', { id: null, input: project('Rumah Halaman') })).json();
    const form = new FormData();
    form.set('projectId', created.id);
    for (let i = 0; i < 5; i++) {
      // Noise, so the near-duplicate check keeps all five.
      const jpeg = await sharp({ create: { width: 90, height: 60, channels: 3, background: '#888', noise: { type: 'gaussian', mean: 128, sigma: 60 } } }).jpeg().toBuffer();
      form.append('files', new File([new Uint8Array(jpeg)], `${i}.jpg`, { type: 'image/jpeg' }));
    }
    expect(await (await post('photos.upload', form)).json()).toMatchObject({ added: 5 });
    const ids: string[] = (await (await get('project.get', `?id=${created.id}`)).json()).photos.map((p: { id: string }) => p.id);
    const chosen = [ids[4], ids[0], ids[2], ids[3]];

    expect((await post('profile.content', { input: { projectPhotos: { [created.id]: ['bad'] } } })).status).toBe(400);
    // An id the project no longer has is left out.
    expect((await post('profile.content', { input: { projectPhotos: { [created.id]: [...chosen, 'gone_gone_00'] } } })).status).toBe(200);
    const { buildModel, renderProfile } = await import('@/server/profile/build');
    const cfg = { title: 'P', groups: [{ category: 'residential' as const, projectIds: [created.id] }], sections: { about: false, services: false, clients: false, contact: false }, coverMediaId: null };
    const photos = (await buildModel(cfg)).groups[0].projects[0].photos;
    expect(photos.map((p) => path.basename(path.dirname(p.file)))).toEqual(chosen);
    expect(photos.map((p) => path.basename(p.file))).toEqual(['p1600.jpg', 'p1000.jpg', 'p1000.jpg', 'p1600.jpg']);
    // Cover, contents, divider and the project's two pages.
    const pages = (b: Buffer) => b.toString('latin1').match(/\/Type \/Page\b/g)?.length;
    expect(pages(await renderProfile(cfg))).toBe(5);

    await post('profile.content', { input: {} }); // back to three chosen by the site, on one page
    expect((await buildModel(cfg)).groups[0].projects[0].photos).toHaveLength(3);
    expect(pages(await renderProfile(cfg))).toBe(4);
  });

  it("a saved cover and About Us photo print only when their project is published and of a chosen category", async () => {
    const add = async (name: string, category: string) => {
      const { id } = await (await post('project.save', { id: null, input: { ...project(name), category, status: 'published' } })).json();
      const form = new FormData();
      form.set('projectId', id);
      // Portrait, so it also serves as the automatic About Us photo.
      const jpeg = await sharp({ create: { width: 60, height: 90, channels: 3, background: '#888', noise: { type: 'gaussian', mean: 128, sigma: 60 } } }).jpeg().toBuffer();
      form.append('files', new File([new Uint8Array(jpeg)], 'c.jpg', { type: 'image/jpeg' }));
      await post('photos.upload', form);
      const photo: string = (await (await get('project.get', `?id=${id}`)).json()).photos[0].id;
      return { id: id as string, photo };
    };
    const house = await add('Rumah Sampul', 'residential');
    const second = await add('Rumah Kedua', 'residential');
    const cafe = await add('Kafe Sampul', 'fnb');
    await post('profile.content', { input: { coverMediaId: cafe.photo, aboutMediaId: cafe.photo } });
    const { buildModel } = await import('@/server/profile/build');
    const printed = async (withCafe = false) => {
      const m = await buildModel({
        title: 'P', coverMediaId: null, sections: { about: true, services: false, clients: false, contact: false },
        groups: [{ category: 'residential', projectIds: [house.id, second.id] }, ...(withCafe ? [{ category: 'fnb' as const, projectIds: [cafe.id] }] : [])],
      });
      return [m.cover, m.about?.photo].map((p) => path.basename(path.dirname(p!.file)));
    };

    expect(await printed(true)).toEqual([cafe.photo, cafe.photo]);
    expect(await printed()).toEqual([house.photo, second.photo]);
    await post('project.flags', { id: cafe.id, patch: { status: 'draft' } });
    expect((await printed(true))[0]).toBe(house.photo);
    await post('project.flags', { id: cafe.id, patch: { status: 'published' } });
    await post('photos.op', { projectId: cafe.id, op: 'hide', photoIds: [cafe.photo] });
    expect((await printed(true))[0]).toBe(house.photo);
    await post('profile.content', { input: {} });
  });

  it("profile.content keeps the PDF's own texts apart from the website; the PDF prints them", async () => {
    expect((await post('profile.content', { input: { about: [''] } })).status).toBe(400);
    const input = { coverMediaId: null, aboutMediaId: null, about: ['Our own words.'], services: [{ name: 'Build', text: 'We build.' }], clients: ['Klien A'], projectPhotos: {} };
    expect((await post('profile.content', { input })).status).toBe(200);
    const d = await (await get('profile.defaults')).json();
    expect(d.content).toEqual(input);
    expect(d.site.about.length).toBeGreaterThan(0); // the website's own text is untouched
    expect(Array.isArray(d.photos)).toBe(true);
    const { buildModel } = await import('@/server/profile/build');
    const m = await buildModel({ title: 'P', groups: [{ category: 'residential', projectIds: [] }], sections: { about: true, services: true, clients: true, contact: false }, coverMediaId: null });
    expect(m.about?.paragraphs).toEqual(['Our own words.']);
    expect(m.services).toEqual([{ name: 'Build', text: 'We build.' }]);
    expect(m.clients).toEqual(['Klien A']);
    await post('profile.content', { input: {} }); // back to the website's texts
    expect((await buildModel({ title: 'P', groups: [{ category: 'residential', projectIds: [] }], sections: { about: true, services: false, clients: false, contact: false }, coverMediaId: null })).about?.paragraphs).toEqual(d.site.about);
  });

  it('returns 500 failed when a read throws', async () => {
    const { READ } = await import('@/server/internal/ops');
    READ.boom = () => { throw new Error('x'); };
    const err = console.error; console.error = () => {};
    const r = await get('boom');
    console.error = err; delete READ.boom;
    expect(r.status).toBe(500);
    expect(await r.json()).toEqual({ ok: false, code: 'failed' });
  });

  describe('instagram connect', () => {
    const callback = async (qs: string) => {
      const { GET } = await import('@/app/api/instagram/callback/route');
      return GET(new Request(`http://x/api/instagram/callback${qs}`));
    };
    const settings = () => import('@/server/settings');

    it('refuses without the Meta app keys', async () => {
      delete process.env.IG_APP_ID; delete process.env.IG_APP_SECRET;
      const r = await post('instagram.authorizeUrl', {});
      expect(r.status).toBe(400);
      expect(await r.json()).toEqual({ ok: false, code: 'invalid' });
    });

    it('stores the state it puts in the authorize URL', async () => {
      process.env.IG_APP_ID = 'app'; process.env.IG_APP_SECRET = 'secret';
      const j = await (await post('instagram.authorizeUrl', {})).json();
      const state = new URL(j.message).searchParams.get('state');
      expect(state).toBeTruthy();
      expect((await settings()).getInstagram().oauthState).toBe(state);
    });

    it('sends a callback with a wrong, stale or missing state back to the finance app', async () => {
      process.env.FINANCE_URL = 'https://fin.test';
      const { getInstagram, setInstagram } = await settings();
      const state = getInstagram().oauthState!;
      const wrong = await callback('?code=c&state=nope');
      expect(wrong.headers.get('location')).toBe('https://fin.test/website/instagram?error=state');
      setInstagram({ oauthState: state, oauthStateAt: new Date(Date.now() - 11 * 60_000).toISOString() });
      expect((await callback(`?code=c&state=${state}`)).headers.get('location')).toBe('https://fin.test/website/instagram?error=state');
      expect(getInstagram().oauthState).toBeNull(); // used once, whatever the outcome
      expect((await callback(`?code=c&state=${state}`)).headers.get('location')).toBe('https://fin.test/website/instagram?error=state');
    });

    it('answers 500 without FINANCE_URL', async () => {
      delete process.env.FINANCE_URL;
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const r = await callback('?code=c&state=x');
      expect(r.status).toBe(500);
      expect(log).toHaveBeenCalledWith(expect.stringContaining('FINANCE_URL'));
      log.mockRestore();
    });
  });
});
