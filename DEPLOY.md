# Deploy SUBA TATTOO

Guia paso a paso para desplegar en Dokploy (VPS con Docker).

## Entornos

| Entorno | URL | Notas |
|---|---|---|
| **Pre-producción / staging** | `https://<staging-origin>` | Subdominio temporal de staging (lo define `PUBLIC_SITE_URL`) — para que el artista revise el sitio mientras se construye. |
| **Producción** | TBD | Dominio propio del artista (ej: `subatattoo.com`). Se configura igual en Dokploy cuando esté disponible. |

> La diferencia entre los dos entornos es **solo el dominio**: el código, el Dockerfile, el pipeline de Dokploy, y el repo de GitHub son los mismos. El origin canónico vive en una sola variable, `PUBLIC_SITE_URL`, que se define como variable del repo en GitHub (build, ver [Paso 6](#paso-6--build-en-github-actions-y-deploy-en-dokploy)) y como env en Dokploy (runtime); de ahí salen `site`, sitemap, canonicals, `robots.txt` y el `base_url` de Decap. Cambiar de staging a producción es swap de DNS + actualizar `PUBLIC_SITE_URL` (y el callback de la OAuth App): **sin editar ni commitear archivos**.

## Estado actual

- **Repo GitHub**: `yusney/suba-tattoo` (Decap config template en `src/cms/config.yml`)
- **Entorno activo**: pre-producción servida en el origin definido por `PUBLIC_SITE_URL`

## Pre-requisitos

- VPS con Dokploy ya instalado y accesible
- Subdominio `tu-dominio.com` con DNS A record apuntando a la IP del VPS
- Cuenta de GitHub con acceso al repo `yusney/suba-tattoo`

## Paso 1 — Crear el repo de GitHub (si todavía no existe)

```bash
# En el directorio del proyecto
cd /home/yusney/app/suba_tattoo
git init
git add .
git commit -m "Initial commit: SUBA TATTOO site"
gh repo create suba-tattoo --private --source=. --push
```

Si no tenés `gh` CLI, creá el repo manualmente en github.com y hacé:

```bash
git remote add origin git@github.com:yusney/suba-tattoo.git
git branch -M main
git push -u origin main
```

## Paso 2 — Crear GitHub OAuth App para Decap CMS

1. Ir a https://github.com/settings/developers
2. Click **New OAuth App**
3. Llenar:
   - **Application name**: `SUBA TATTOO CMS`
   - **Homepage URL**: `https://tu-dominio.com`
   - **Authorization callback URL**: `https://tu-dominio.com/admin/callback`
4. Click **Register application**
5. Copiar el **Client ID** y generar un **Client Secret**.

Necesitarás el **Client ID** y **Client Secret** de la OAuth App. Se configuran como variables de entorno en Dokploy (paso 4) con nombres `OAUTH_CLIENT_ID` y `OAUTH_CLIENT_SECRET`.

## Paso 3 — Configurar Decap CMS

El config de Decap es un **template** versionado en `src/cms/config.yml`. El dominio real no está en el repo: en build, el endpoint `src/pages/admin/config.yml.ts` reemplaza el token `__SITE_URL__` por el origin de `PUBLIC_SITE_URL` y emite el `/admin/config.yml` que se sirve. Decap no soporta variables de entorno dentro del YAML, así que la sustitución ocurre en build time.

```yaml
backend:
  name: github
  repo: yusney/suba-tattoo
  branch: main
  base_url: __SITE_URL__   # -> origin de PUBLIC_SITE_URL en build
  auth_endpoint: auth
```

El backend `github` apunta al proxy OAuth del propio container (`base_url + /auth`). El proxy corre como proceso Node dentro del container; Dokploy/Traefik no necesita config adicional.

Para cambiar el dominio en el futuro: actualizá la variable `PUBLIC_SITE_URL` del repo en GitHub (build) y la env de Dokploy (runtime) — ver [Paso 4d](#paso-4d--required-environment-build--runtime) — y volvé a correr el workflow. No hay que editar ni commitear archivos.

## Paso 4 — Crear proyecto en Dokploy

1. Login en Dokploy (ej: `https://dokploy.tu-dominio.com` o donde lo tengas)
2. Click **Create Project** → nombre: `suba-tattoo`
3. Dentro del proyecto, click **Create Service** → **Application**
4. **Source**: GitHub → seleccionar repo `yusney/suba-tattoo`, branch `main`
5. **Build type**: **Dockerfile** (no Docker Compose, no Build Pack, no Nixpacks — nosotros tenemos un Dockerfile multi-stage custom)
6. Antes de desplegar, abrir **Environment** y agregar:
   - `OAUTH_CLIENT_ID`: Client ID de la OAuth App del paso 2
   - `OAUTH_CLIENT_SECRET`: Client Secret de la OAuth App del paso 2
   - `RESEND_API_KEY`, `CONTACT_TO_EMAIL`, `CONTACT_FROM_EMAIL` — ver [Paso 4b — Configurar envío de emails (Resend)](#paso-4b--configurar-envío-de-emails-resend) para detalle de cada variable y pre-requisitos
7. Click **Deploy**

> Setup inicial. Una vez funcionando, migrar al build en GitHub Actions del [Paso 6](#paso-6--build-en-github-actions-y-deploy-en-dokploy): el VPS deja de construir la imagen.

Dokploy va a:
- Clonar el repo
- Construir la imagen Docker (multi-stage, ~2-3 min la primera vez)
- Levantar el container exponiendo el puerto 80 (que es el `EXPOSE` de nuestro Dockerfile)
- Configurar Traefik como reverse proxy

## Paso 4b — Configurar envío de emails (Resend)

Los formularios de contacto (`/`) y reserva (`/reserva`) están cableados para enviar emails vía [Resend](https://resend.com). Si las tres variables de abajo no están configuradas, el sidecar Node sigue arrancando (Decap sigue funcionando) pero `POST /api/contact` responde **503 `email_not_configured`** y el frontend muestra "El servidor no está disponible ahora".

### Qué hace cada variable

| Variable | Qué es |
|---|---|
| `RESEND_API_KEY` | API key de Resend con permiso **Sending access** (NO full access). Crear en [resend.com/api-keys](https://resend.com/api-keys). |
| `CONTACT_TO_EMAIL` | Dirección que **recibe** los mensajes de los formularios (el inbox del artista). Staging puede ser un email personal del dev; producción debería ser el inbox del estudio (ej. `hola@subatattoo.es`). |
| `CONTACT_FROM_EMAIL` | Dirección que aparece como **remitente** del email. Formato: `"Nombre <mail@dominio>"`. **DEBE** ser una dirección de un dominio verificado dentro de Resend — si no, Resend rechaza el envío. |

### Pre-requisito para producción: verificar dominio

Resend exige verificar el dominio del `CONTACT_FROM_EMAIL` antes de permitir envíos hacia destinatarios externos. Sin dominio verificado, solo se puede enviar desde `onboarding@resend.dev` y **solo hacia emails de la cuenta Resend** (sirve para probar el flujo, no para producción).

Pasos para producción:

1. Crear cuenta en [resend.com](https://resend.com).
2. **Domains → Add Domain** → agregar el dominio del estudio (ej. `subatattoo.es`).
3. Resend devuelve registros DNS: **MX en el subdominio `send.`** (ej. `send.subatattoo.es → feedback-smtp.us-east-1.amazonses.com`), **DKIM** y **DMARC**. Agregarlos en el panel DNS del dominio y esperar a que Resend confirme la verificación.
4. Crear API key con permiso **Sending access** → guardar como `RESEND_API_KEY`.

En staging el dominio temporal es `tu-dominio.com`; mientras ese dominio no esté verificado en Resend, podés probar el flujo enviando a tu propio email vía `onboarding@resend.dev` (limitaciones de Resend: solo hacia emails de la cuenta que creó la API key).

### Setup en Dokploy

1. Service `suba-tattoo` → tab **Environment**.
2. Agregar las tres variables:

   ```
   RESEND_API_KEY=re_xxxxxxxxxxxxxxxxxxxxxxxxxx
   CONTACT_TO_EMAIL=tu-email@ejemplo.com
   CONTACT_FROM_EMAIL="SUBA TATTOO <noreply@subatattoo.es>"
   ```

3. **Deploy** / redeploy para que Dokploy re-inyecte las variables en el container.

### Verificación

- [ ] `curl -sI https://<host>/api/contact` → `405 Method Not Allowed` (el endpoint existe; sin `-X`, defaults to GET, el handler devuelve 405)
- [ ] `curl -X POST https://<host>/api/contact -H 'Content-Type: application/json' -d '{"form":"contact","name":"Test","email":"test@test.com","body":"X","style":"Y","description":"Z","website":""}'` → `200 {"ok":true}` y el email aparece en el inbox de `CONTACT_TO_EMAIL`
- [ ] Sin las variables configuradas: el mismo curl devuelve `503 {"error":"email_not_configured"}` y el log del container muestra el warning de startup
- [ ] El campo honeypot `website` (o `sitio_web` en reserva) con valor no-vacío devuelve `200 {"ok":true}` **sin** enviar email

### Casilla que recibe los formularios (producción)

`CONTACT_TO_EMAIL` recibe datos personales de clientes (nombre, contacto, descripción del proyecto). La casilla debe pertenecer a un servicio que firme un contrato de encargo del tratamiento. Una cuenta personal de Gmail no lo ofrece; Google Workspace sí (Cloud Data Processing Addendum). Reenviar una dirección del dominio a un Gmail personal no resuelve el problema: los datos terminan en la misma cuenta.

Cambio de casilla, en este orden:

1. Contratar Google Workspace para `subatattoo.es` y crear la casilla del estudio (ej. `hola@subatattoo.es`).
2. En la consola de administración de Workspace, aceptar el Cloud Data Processing Addendum (sección de cumplimiento legal de la cuenta).
3. En Cloudflare DNS, agregar los registros que indique el asistente de Workspace, todos en modo **DNS only**:
   - TXT de verificación del dominio.
   - MX en la raíz del dominio. Hoy la raíz no tiene MX, así que no hay nada que reemplazar.
   - SPF en la raíz (`v=spf1 include:_spf.google.com ~all`). La raíz no tiene SPF hoy; si más adelante aparece otro, combinar ambos en un solo registro.
   - DKIM de Google (`google._domainkey`), generado desde la consola.
   - No tocar los registros de Resend (subdominio `send.` y su DKIM): siguen siendo los del envío.
4. Enviar un correo de prueba desde fuera hacia la casilla nueva y confirmar que llega.
5. En Dokploy → Environment, cambiar `CONTACT_TO_EMAIL` por la casilla nueva y redesplegar.
6. Enviar el formulario de contacto desde el sitio y confirmar que el mensaje llega a la casilla nueva.
7. Mergear el PR que actualiza la sección 6 de la política de privacidad, actualizando antes la fecha de "Última actualización" en los tres idiomas.
8. Revisar los mensajes de clientes que quedaron en la cuenta personal: pasar a la casilla nueva los que haga falta conservar y borrar el resto.

## Paso 4c — Configurar anti-bot (Cloudflare Turnstile)

Los formularios de contacto (`/`) y reserva (`/reserva`) están protegidos con [Cloudflare Turnstile](https://developers.cloudflare.com/turnstile/), un CAPTCHA invisible que corre challenges en background (proof-of-work, browser probing) sin interrumpir al usuario real. Solo muestra un checkbox si el visitante parece sospechoso. Es gratis, GDPR-friendly y no manda tráfico a Google.

El sidecar verifica server-side el token antes de cualquier envío: si el captcha rechaza, el form devuelve `403 captcha_rejected` y **no se manda email**. Defensa en profundidad con el rate-limit (Paso 4a) y el honeypot (silently accepted).

### Qué hace cada variable

| Variable | Descripción |
|---|---|
| `PUBLIC_TURNSTILE_SITE_KEY` | Sitekey pública, expuesta al browser. Formato: `0x4AAAAAAA...`. Se inyecta vía `import.meta.env` en build time. |
| `TURNSTILE_SECRET_KEY` | Secret key para verificar contra `challenges.cloudflare.com/turnstile/v0/siteverify`. **NUNCA** exponer públicamente. Formato: `0x4AAAAAAA...`. |

Si falta `TURNSTILE_SECRET_KEY`:
- **Producción**: el sidecar rechaza todos los submissions con `503 captcha_misconfigured` (fail closed, ver log).
- **Desarrollo**: el sidecar skipea la verificación con un warning en consola, los forms funcionan sin captcha.

### Pre-requisito: crear el site en Cloudflare

1. Ir a [Cloudflare Dashboard → Turnstile](https://dash.cloudflare.com/?to=/:account/turnstile) → **Add Widget**
2. Llenar:
   - **Widget name**: `SUBA TATTOO`
   - **Hostname**: `tu-dominio.com` (o el dominio final en producción)
   - **Widget Mode**: **Managed** (recomendado — invisible para usuarios legítimos, solo muestra checkbox si el riesgo es alto)
3. Click **Create**
4. Copiar las dos keys que aparecen en el panel:
   - **Site Key** → `PUBLIC_TURNSTILE_SITE_KEY`
   - **Secret Key** → `TURNSTILE_SECRET_KEY`

### Setup en Dokploy

En el service del sitio → tab **Environment** → agregar las dos variables:

```
PUBLIC_TURNSTILE_SITE_KEY=0x4AAAAAAAXXXXXXXXXXXX
TURNSTILE_SECRET_KEY=0x4BBBBBBBXXXXXXXXXXXX
```

Redeploy. Las variables se inyectan al container en el siguiente arranque del sidecar.

### Verificación

Después del redeploy, smoke tests contra `/api/contact`:

- [ ] **Sin token de captcha** (form submit sin widget, o token vacío) → `400 {"error":"captcha_required"}` y log `contact_captcha_missing`
- [ ] **Token inválido** (string cualquiera, ej. `"FAKE-TOKEN"`) → `403 {"error":"captcha_rejected"}` y log `contact_captcha_rejected` con `error-codes` de Turnstile
- [ ] **Token válido** (token real de un submit desde el browser, o test key `1x00000000000000000000AA` con secret matching) → `200 {"ok":true}` y log `contact_captcha_verified`
- [ ] **Sin `TURNSTILE_SECRET_KEY` en producción** → `503 {"error":"captcha_misconfigured"}` y error en stdout del container

En el browser, verificar visualmente que el widget aparece (puede ser invisible managed → no se ve nada, eso es correcto) y que el form submitea normalmente sin necesidad de interacción humana (los challenges corren en background).

### Próximo paso

Volver a [Paso 5 — Configurar dominio](#paso-5--configurar-dominio).

## Paso 4d — Required environment (build + runtime)

`PUBLIC_SITE_URL` is needed in **two places**, both set on the Dokploy service:

1. **Build arg** — the Astro build reads it for `site`, sitemap, canonicals, `robots.txt`, and the generated `/admin/config.yml`. The image is built by GitHub Actions (see [Paso 6](#paso-6--build-en-github-actions-y-deploy-en-dokploy)), so set it as a **repository variable** in GitHub (Settings → Secrets and variables → Actions → Variables), together with `PUBLIC_TURNSTILE_SITE_KEY`. Build args configured in Dokploy are no longer used.
2. **Runtime env** — the OAuth sidecar uses it as the `redirect_uri` origin. Service → **Environment** tab.

```
PUBLIC_SITE_URL=https://tu-dominio.com   # GitHub repo variable (build) AND Dokploy env (runtime)
NODE_ENV=production
TURNSTILE_SECRET_KEY=0x4BBBBBBBXXXXXXXXXXXX
```

- `PUBLIC_SITE_URL`: single source of truth for the canonical origin. At **build** it drives `site`, sitemap, canonicals, `robots.txt` and the Decap `base_url` (the `__SITE_URL__` token in `src/cms/config.yml`); at **runtime** it is the OAuth `redirect_uri` origin (`<origin>/admin/callback?provider=github`). Must match the GitHub OAuth App callback URL exactly (no trailing slash). Required in production — when unset (or `false`) the build fails and the sidecar falls back to `http://localhost:4321`, which breaks CMS login on the live domain.
- `NODE_ENV`: must be exactly `production`. Any other value runs the sidecar in dev mode (captcha verification skipped when the secret is missing).
- `TURNSTILE_SECRET_KEY`: required in production; submissions are rejected with `503 captcha_misconfigured` when missing.

Network: the origin must accept HTTP traffic only from Cloudflare ranges (cf-guard / firewall locked to Cloudflare IPs). The sidecar trusts `CF-Connecting-IP` for rate limiting and captcha `remoteip`, which is only unspoofable behind that restriction.

## Paso 5 — Configurar dominio

1. En el service recién creado, ir al tab **Domains**
2. Click **Add Domain**
3. Llenar:
   - **Host**: `tu-dominio.com`
   - **Path**: `/` (dejar vacío o `/`)
   - **Container Port**: `80` (porque nginx escucha en 80 dentro del container)
   - **HTTPS**: **activado** (toggle on)
   - **Certificate**: `letsencrypt` (default)
4. Click **Save**

Dokploy automáticamente:
- Genera el archivo de config de Traefik para este dominio
- Solicita el certificado SSL a Let's Encrypt (puede tardar 1-2 min)
- Configura el routing del dominio al container

**No requiere redeploy** — los cambios de dominio en Dokploy se aplican via hot reload de Traefik.

**Importante**: el DNS A record de `tu-dominio.com` tiene que apuntar a la IP del VPS **antes** de configurar el dominio en Dokploy, si no Let's Encrypt no va a poder validar el certificado.

## Paso 6 — Build en GitHub Actions y deploy en Dokploy

Construir la imagen en el mismo VPS que sirve la web consume CPU/RAM y puede congelar el servidor ([Dokploy: Going Production](https://docs.dokploy.com/docs/core/applications/going-production)). Por eso la imagen se construye en GitHub Actions (`.github/workflows/deploy.yml`) y Dokploy solo la descarga y reinicia el container.

Flujo: push a `main` (incluido cada **Publicar** del CMS) → Actions construye y sube `ghcr.io/yusney/suba-tattoo:main` (y `:sha-<commit>`) → llama a `POST /api/application.deploy` de Dokploy. Si hay varios pushes seguidos, el run más nuevo cancela al anterior y se despliega una sola vez.

### Migración (una sola vez, en este orden)

1. **Variables del repo** (GitHub → Settings → Secrets and variables → Actions → **Variables**): crear `PUBLIC_SITE_URL` y `PUBLIC_TURNSTILE_SITE_KEY` con los mismos valores que tenían los build args de Dokploy.
2. **Dokploy**: en el service, tab **General**, poner **Auto Deploy → OFF** (si no, cada push construiría también en el VPS).
3. **Mergear el PR** del workflow. El primer run construye y sube la imagen; el job de deploy se salta (todavía no hay secrets) con el aviso `Dokploy secrets are not configured`.
4. **Hacer pública la imagen**: GitHub → perfil → **Packages** → `suba-tattoo` → **Package settings** → **Change visibility → Public**. El repo ya es público y la imagen no contiene secretos (se inyectan en runtime), así Dokploy la descarga sin credenciales.
5. **Dokploy → Source**: cambiar de GitHub a **Docker**, imagen `ghcr.io/yusney/suba-tattoo:main`. Las variables de **Environment** (OAuth, Resend, Turnstile secret, `PUBLIC_SITE_URL`, `NODE_ENV`) y el dominio se mantienen. Click **Deploy** y verificar el sitio ([Paso 6 — Verificar](#paso-6--verificar)).
6. **API de Dokploy**: Settings → Profile → **API/CLI** → generar una API key. El `applicationId` sale de la URL del service en Dokploy.
7. **Secrets del environment `production`** (GitHub → Settings → **Environments** → `production`): en **Deployment branches and tags** dejar solo la rama `main`, y en **Environment secrets** crear `DOKPLOY_URL` (ej. `https://dokploy.tu-dominio.com`, sin `/` final), `DOKPLOY_API_KEY`, `DOKPLOY_APPLICATION_ID`. **No** usar *Repository secrets*: esos los puede leer un workflow modificado en cualquier rama; los del environment solo los ve un workflow que corre desde `main`.
8. **Probar**: GitHub → Actions → **Build and deploy** → **Run workflow**. El job *Trigger Dokploy deploy* debe terminar en verde y Dokploy mostrar un deploy nuevo.

**Ojo con Cloudflare**: los runners de GitHub tienen que poder llegar a `DOKPLOY_URL`. Si el panel está detrás de Cloudflare con WAF/Bot Fight Mode, puede devolver 403/challenge al runner; en ese caso, agregar una regla que permita `/api/application.deploy` con el header `x-api-key`.

**Si el panel está detrás de Cloudflare Access**, el runner necesita un *service token* para pasar:

1. Zero Trust → Controles de Access → Credenciales de servicio → crear un service token. El Client Secret se muestra una sola vez; si se pierde, usar `···` → *Rotate secret*.
2. En la aplicación de Access del panel, agregar una política con acción **Service Auth** que incluya ese token.
3. Guardar `CF_ACCESS_CLIENT_ID` y `CF_ACCESS_CLIENT_SECRET` en el environment `production`.

El token vence en la fecha elegida al crearlo. Si vence o la política falta, el job **Trigger Dokploy deploy** falla con `HTTP 302` o `HTTP 403`, y el sitio sigue con la versión anterior.

**Rollback**: en Dokploy, cambiar la imagen a `ghcr.io/yusney/suba-tattoo:sha-<commit-anterior>` y desplegar.

## Paso 6 — Verificar

```bash
# Deberia devolver HTML del sitio
curl -sI https://tu-dominio.com

# Verificar el admin (deberia servir el HTML del panel)
curl -sI https://tu-dominio.com/admin/

# Verificar que /en/ y /ca/ funcionan (i18n)
curl -sI https://tu-dominio.com/en/
curl -sI https://tu-dominio.com/ca/

# Sitemap
curl -sI https://tu-dominio.com/sitemap-index.xml

# OG image
curl -sI https://tu-dominio.com/images/og/og-default.jpg
```

## Paso 7 — Onboarding del artista

1. El artista va a `https://tu-dominio.com/admin/`
2. Click **Login with GitHub**
3. GitHub le pide autorizar la OAuth App
4. Una vez autorizado, ve el panel de Decap con todas las colecciones

El artista necesita tener acceso de escritura al repo de GitHub. Opciones:
- Agregarlo como **collaborator** del repo (Settings → Collaborators)
- O usar una **GitHub Organization** donde ambos sean miembros

## Cuando consigan el dominio final (cutover pre-prod → producción)

1. Comprar el dominio definitivo (ej: `subatattoo.com`)
2. Configurar DNS A record → IP del VPS
3. En Dokploy, agregar el dominio final al service (mantener el staging origin también para preview si querés, o removerlo)
4. Actualizar `PUBLIC_SITE_URL` al dominio final en la variable del repo de GitHub (build) y en la env de Dokploy (runtime), y volver a correr el workflow **Build and deploy** (Actions → Run workflow). Eso regenera `site`, sitemap, canonicals, `robots.txt` y el `base_url` de Decap en un solo paso.
5. En GitHub OAuth App, agregar el nuevo callback URL (podés tener varios callbacks en una misma OAuth App)
6. Verificar con `curl -sI https://[dominio-final]`

> **Tip de roll-back rápido:** como Dokploy mantiene el staging origin mientras siga configurado, si algo falla en producción volvés a la imagen anterior: en Dokploy cambiá la imagen a `ghcr.io/yusney/suba-tattoo:sha-<commit-anterior>`, restaurá la env `PUBLIC_SITE_URL` al valor anterior y desplegá. Redesplegar sin cambiar la imagen **no** cambia el origin compilado: para un build nuevo con otro `PUBLIC_SITE_URL` hay que actualizar la variable del repo y volver a correr el workflow.

## Mantenimiento

### Ver logs
```
En Dokploy UI → tu proyecto → tu servicio → Logs
```

### Actualizar el sitio
```bash
# Hacer cambios, commitear, pushear — GitHub Actions construye la imagen y pide el deploy a Dokploy
git add .
git commit -m "Tu mensaje"
git push
```

### Mantenimiento de dependencias

Las dependencias se actualizan con [Renovate](https://docs.renovatebot.com/) (`renovate.json`) y cada PR pasa por el workflow `CI` (`.github/workflows/ci.yml`), que tiene dos checks separados: **Build** (`pnpm install --frozen-lockfile` y `pnpm build`) y **Audit** (`pnpm audit --audit-level=high`). Este workflow no lee secretos. El check Audit consulta la base de advisories en vivo, así que puede empezar a fallar sin que cambie nada en el repo cuando se publica una vulnerabilidad nueva. Es intencional: obliga a corregirla.

Política:

- **Espera de 3 días** antes de proponer una versión nueva, como defensa ante paquetes publicados con malware y retirados después.
- **Parches de seguridad** sin esa espera y en cualquier momento, con la etiqueta `security`.
- **Automerge** de `patch`, `minor`, `pin` y `digest`, solo si pasan **todos** los checks, Audit incluido. Lo hace Renovate mismo (`platformAutomerge: false`), no el auto-merge de GitHub, que solo esperaría los checks obligatorios.
- **Revisión manual** de las versiones `major`, de los `minor` en paquetes `0.x` y del mantenimiento semanal del lockfile. Este último puede traer dependencias transitivas recién publicadas, a las que no se les aplica la espera de 3 días.
- Las GitHub Actions y las imágenes Docker quedan fijadas por hash (digest) y Renovate actualiza ese hash.
- Los PRs salen los lunes antes de las 7:00 (Europe/Madrid). El issue **Dependency Dashboard** lista lo que está pendiente.

Configuración única en GitHub (hay que hacerla a mano):

1. Instalar la app [Renovate](https://github.com/apps/renovate) solo en este repo y mergear el PR de onboarding que abre (o descartarlo, porque `renovate.json` ya existe).
2. Protección de `main` (**Settings → Branches**):
   - *Require status checks to pass* con **Build** como único check obligatorio, emitido por GitHub Actions.
   - Sin *Require a pull request*: el CMS ya publica mediante PRs (`publish_mode: editorial_workflow`).
   - Sin *Do not allow bypassing*: los admins pueden saltarse la regla.
   - Force-push y borrado de la rama bloqueados.
3. La persona que edita contenido en el CMS tiene que tener permiso **Write** en el repo, nunca **Admin**: así su publicación pasa por el check Build.

**Audit** no es obligatorio a propósito. Si se publica una vulnerabilidad nueva en una dependencia, el editor del CMS sigue pudiendo publicar contenido. El check falla en `main` y en los PRs, y lo resuelve quien mantiene el código.

Si el editor publica justo después de guardar, Decap puede responder con un error porque el check Build todavía está corriendo (tarda unos 30 segundos). Se resuelve reintentando la publicación.

Si `CI` falla por una vulnerabilidad nueva en una dependencia transitiva y todavía no hay versión corregida del paquete que la trae, se puede forzar con `pnpm.overrides` en `package.json`. Usá un rango dentro de la misma versión mayor (`^x.y.z`), limitado a ese paquete padre (`padre>dependencia`), y quitalo cuando el padre publique la versión corregida.

### Content-Security-Policy

La CSP está en modo **Report-Only**: no bloquea nada, pero el navegador avisa de cada violación a `/api/csp-report`. El sidecar las registra como eventos `csp_violation`, con estos campos:

| Campo | Contenido |
|---|---|
| `directive` | La directiva violada, por ejemplo `script-src-elem` o `img-src`. |
| `blocked` | El origen del recurso bloqueado (`https://dominio`), su esquema (`data`, `javascript`) o una palabra clave de CSP (`inline`, `eval`). Nunca la URL completa. `other` significa un valor que no es URL ni palabra clave, normalmente un reporte falso. |
| `documentPath` | La página donde ocurrió, sin query string. |
| `sourceFile`, `line`, `column` | El script que la causó, sin query string. |

No se registran IPs, query strings ni fragmentos de código. El endpoint acepta hasta 60 requests por IP por minuto y registra como máximo 20 violaciones por request. Lo que pasa de ahí se descarta, porque son solo telemetría.

Hay dos políticas, las dos en `nginx.conf`, en el `map $uri $csp_report_only`:

- **El sitio:** permite lo propio y Cloudflare Turnstile.
- **`/admin/`:** permite Decap CMS (bundle de unpkg, API de GitHub, avatares).

**Cómo pasar a bloqueo (fase 2):**

1. Dejar correr una o dos semanas, usando el CMS con normalidad: entrar, editar, subir una imagen, publicar.
2. Revisar los eventos en Dokploy → Logs, filtrando por `csp_violation`.
3. Por cada `blocked` legítimo, agregar ese origen a la directiva correspondiente. Las extensiones del navegador aparecen como `chrome-extension` o `moz-extension`: ignorarlas.
   - Las palabras clave no se resuelven agregando un origen. Si un `blocked: "inline"` o `blocked: "eval"` es legítimo, hay que agregar `'unsafe-inline'` o `'unsafe-eval'` a esa directiva, o un hash del script.
   - En `/admin/` esto es esperable: Decap puede necesitar `'unsafe-eval'` en `script-src`. **No pasar `/admin/` a bloqueo mientras aparezcan esos reportes**, porque el CMS dejaría de funcionar.
4. Cuando ya no aparezcan violaciones legítimas, cambiar `Content-Security-Policy-Report-Only` por `Content-Security-Policy` en `nginx.conf`. Se puede hacer primero en el sitio y después en `/admin/`.

### Backup del VPS
Recomendado: cron + restic a S3/B2 cada noche. El código está en GitHub, pero los uploads via Decap CMS también commitean al repo, así que con backups del VPS estás cubierto.

### Monitor
Uptime Kuma (open source) en otro container, o similar. Apuntarlo a `https://tu-dominio.com`.

## Troubleshooting

**El sitio no carga después del deploy:**
- Verificar logs en Dokploy
- Verificar que el DNS A record del subdominio apunta a la IP del VPS
- Verificar que el healthcheck pasa (`/` debe devolver 200)
- Verificar que Traefik pudo obtener el certificado SSL (puede tardar 1-2 min)

**El Login no completa el OAuth:**
- Verificar que `OAUTH_CLIENT_ID` y `OAUTH_CLIENT_SECRET` estén presentes en las variables de entorno del container en Dokploy
- Verificar que `curl -sI https://<host>/auth` redirija a `github.com`. Si responde `429`, esa IP inició más de 20 logins en un minuto (evento `oauth_auth_rate_limited` en los logs): esperar un minuto.
- Si en los logs aparece `oauth_github_unreachable`, GitHub no respondió dentro de los 10 s del timeout. Es un fallo transitorio: reintentar el login.
- Verificar que la `Authorization callback URL` en GitHub OAuth App sea EXACTAMENTE `https://<host>/admin/callback` (sin trailing slash, con https)
- Verificar que `PUBLIC_SITE_URL` (variable del repo en GitHub, usada en el build) coincida con el dominio real: el `/admin/config.yml` servido se genera con ese origin en `base_url` (`auth_endpoint: auth`), así que un build con el valor viejo deja el login apuntando al dominio equivocado

**Las imágenes no se ven:**
- Verificar que la carpeta `public/images/` se commitea al repo
- Verificar que nginx sirve archivos estáticos correctamente (no debería haber problema con este Dockerfile)

**Las traducciones no funcionan:**
- Verificar que las URLs `/en/` y `/ca/` devuelven 200 (curl)
- Si dan 404, verificar la config de i18n en `astro.config.mjs`

**Los formularios devuelven "El servidor no está disponible ahora":**
- El frontend muestra ese mensaje cuando `POST /api/contact` responde `503`. Verificar que `RESEND_API_KEY`, `CONTACT_TO_EMAIL` y `CONTACT_FROM_EMAIL` estén en el tab Environment del service en Dokploy.
- Si las variables están bien pero Resend rechaza el envío (`502 email_send_failed` en logs), verificar que el dominio en `CONTACT_FROM_EMAIL` esté verificado en el dashboard de Resend. Resend rechaza con `403`/`422` cualquier envío desde un dominio no verificado.
- Verificar logs del container: `Dokploy UI → service → Logs` y buscar líneas con `event: "contact_send_failed"` — el campo `upstreamStatus` indica el código HTTP exacto de Resend y `upstreamError` el tipo de error (por ejemplo `validation_error`). El mensaje completo de Resend no se loguea porque puede incluir datos del visitante; para verlo, revisá los logs en el dashboard de Resend. Si en lugar de eso aparece `errorType: "TimeoutError"`, Resend no respondió dentro de los 10 s del timeout.
