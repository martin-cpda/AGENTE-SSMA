# Infra — Chatbot agéntico Braskem Idesa (AWS CDK)

Proyecto CDK (TypeScript) que despliega la arquitectura del chatbot agéntico basado en
**Bedrock AgentCore + S3 Vectors**. Todo se despliega en **us-east-1** (requisito del WAF
con scope `CLOUDFRONT`).

## Stacks

| Stack (id) | `stack-*` en la arquitectura | Contenido |
|---|---|---|
| `WorkflowDocumentsStack` | `stack-workflow-documents` | Documents bucket (S3) + Bedrock Knowledge Base + S3 Vectors (vector store). |
| `ChatbotWorkflowStack` | `stack-chatbot-workflow` | WebSocket API Gateway, 4 Lambdas Python, DynamoDB (Connections/Session/Prompts), SNS Messages Topic, SQS Incoming/Outgoing (+DLQ). |
| `FrontendStack` | `stack-frontend-aws` | S3 privado + CloudFront (OAC) + WAF (Common Rule Set + rate limit). |

> `stack-agentcore` está **fuera de alcance** de este proyecto; los recursos que consumirá se
> exportan vía `CfnOutput` (`ChatbotPromptsTableName`, `ChatbotKnowledgeBaseId`).

## Estructura del proyecto

```
infra/
├── bin/infra.ts                 # entrypoint: instancia las 3 stacks (region us-east-1)
├── lib/
│   ├── workflow-documents-stack.ts
│   ├── chatbot-workflow-stack.ts
│   └── frontend-stack.ts
├── lambdas/                     # código fuente Python de las Lambdas (assets, no se modifican)
│   ├── wss-connection-handler/
│   ├── wss-incoming-message-handler/
│   ├── wss-outgoing-message-handler/
│   └── request-handler/         # incluye genai_core/
├── layers/boto3/                # capa boto3 (generada localmente; en .gitignore)
├── test/                        # tests de jest (síntesis)
├── cdk.json                     # app = npx ts-node bin/infra.ts
└── package.json
```

## Toolchain requerido

| Herramienta | Versión | Notas |
|---|---|---|
| Node.js | ≥ 20.x LTS | runtime de CDK/TypeScript |
| npm | ≥ 10.x | gestiona el CDK CLI local |
| Python | 3.12 | runtime de las Lambdas y generación de la capa boto3 |
| AWS CLI | v2 | credenciales + `cdk bootstrap` |
| Docker | **no requerido** | se evita a propósito (capas Python puro) |

> **Usa el CDK local, no uno global.** El proyecto fija `aws-cdk@2.1127.0` en `devDependencies`
> y `aws-cdk-lib@2.259.0` (cloud assembly schema 54). Un CLI global más antiguo falla con
> `Cloud assembly schema version mismatch`. Ejecuta siempre **`npx cdk ...`** (o `npm run cdk -- ...`).

## Requisitos previos (una sola vez)

1. **Dependencias npm:**
   ```bash
   npm install
   ```
2. **Capa de boto3** (incluye el cliente `bedrock-agentcore`; sin Docker, boto3 es Python puro):
   ```bash
   python -m pip install boto3 -t layers/boto3/python
   ```
   > Esta carpeta está en `.gitignore`; **regenérala tras clonar.**
   >
   > **Windows + OneDrive:** OneDrive puede convertir la carpeta en placeholder "online-only" y
   > romper el fingerprint de CDK con `EPERM: scandir`. Mitigaciones:
   > 1. Marca `layers/boto3` como **"Conservar siempre en este dispositivo"** (o
   >    `attrib +P -U layers\boto3 /S /D`) para que no se deshidrate.
   > 2. Si ya quedó inaccesible, genera la capa **fuera** de OneDrive y pásala por contexto:
   >    `npx cdk synth -c boto3LayerPath=C:\ruta\fuera\de\onedrive\boto3` (esa ruta debe
   >    contener un subdirectorio `python/`).
3. **Versión de la capa Powertools.** Se usa la capa pública administrada de AWS Lambda Powertools
   (incluye pydantic). La versión por defecto puede haber cambiado; confírmala y pásala por
   contexto si difiere:
   ```bash
   aws lambda list-layer-versions \
     --layer-name AWSLambdaPowertoolsPythonV3-python312-x86_64 --region us-east-1
   # luego: npx cdk deploy --all -c powertoolsLayerVersion=<N>
   ```

## Cuenta y perfil de despliegue

La **región es fija (`us-east-1`)**; la **cuenta se toma de tus credenciales del AWS CLI**
(`bin/infra.ts` lee `process.env.CDK_DEFAULT_ACCOUNT`). No hay cuenta hardcodeada: el destino lo
determina el perfil/credenciales activas.

1. **Configura un perfil con nombre** (recomendado para no depender del `default`):
   ```bash
   aws configure --profile braskem-idesa          # access key / secret / region us-east-1
   # o SSO:
   aws configure sso --profile braskem-idesa
   ```
2. **Verifica a qué cuenta apuntas** antes de cualquier deploy:
   ```bash
   aws sts get-caller-identity --profile braskem-idesa
   ```
3. **Selecciona el perfil** en cada comando con `--profile`, o expórtalo a la sesión:
   ```bash
   export AWS_PROFILE=braskem-idesa                # PowerShell: $env:AWS_PROFILE = "braskem-idesa"
   ```
   > El CDK CLI acepta `--profile`; las llamadas auxiliares del AWS CLI (`list-layer-versions`,
   > `sts`) lo necesitan por separado.
4. **Bootstrap de la cuenta/región** (una vez por cuenta+región; crea el bucket/roles de assets):
   ```bash
   npx cdk bootstrap aws://<ACCOUNT_ID>/us-east-1 --profile braskem-idesa
   ```

## Contexto configurable

| Clave | Default | Descripción |
|---|---|---|
| `powertoolsLayerVersion` | `21` | Versión de la capa administrada de Powertools (python3.12 x86_64). |
| `agentcoreRuntimeVersion` | `DEFAULT` | Qualifier que el request-handler pasa a `invoke_agent_runtime`. |
| `boto3LayerPath` | `layers/boto3` | Ruta a la capa boto3. Útil para apuntar fuera de OneDrive en Windows (debe contener `python/`). |

Se pasan con `-c clave=valor`, p. ej. `npx cdk deploy --all -c powertoolsLayerVersion=23`.

## Comandos

| Comando | Descripción |
|---|---|
| `npm install` | instala dependencias (incluye el CDK CLI local) |
| `npm run build` | verifica tipos (`tsc --noEmit`; el app corre con ts-node, no se emiten `.js`) |
| `npm test` | tests de jest (síntesis) |
| `npx cdk synth` | sintetiza las plantillas CloudFormation a `cdk.out/` |
| `npx cdk diff` | compara las stacks con lo desplegado |
| `npx cdk deploy --all` | despliega las 3 stacks |
| `npx cdk deploy ChatbotWorkflowStack` | despliega una stack puntual |
| `npx cdk destroy --all` | elimina las stacks (ver nota del VectorBucket) |

Ejemplo de despliegue completo apuntando a un perfil concreto:

```bash
npx cdk deploy --all \
  --profile braskem-idesa \
  -c powertoolsLayerVersion=<N>
```

## Verificación end-to-end

1. `npm run build && npx cdk synth` (las 3 stacks sintetizan).
2. `npx cdk deploy --all --profile <perfil>` en una cuenta de prueba (us-east-1).
3. **WebSocket:** `wscat -c <WebSocketURL>` y enviar
   `{"action":"run","data":{"text":"hola","agentcoreRuntimeArn":"<arn>"}}`; revisar respuesta y
   logs en CloudWatch de las 4 Lambdas.
4. **Frontend:** abrir `https://<DistributionDomainName>`; confirmar el WebACL asociado.
5. **Documentos/KB:** subir un archivo a `DocumentsBucket`, lanzar ingestion job y verificar la
   Knowledge Base.

## Notas

- Recursos en modo dev (`RemovalPolicy.DESTROY`, `autoDeleteObjects`). **Endurecer para producción.**
- El `VectorBucket` de S3 Vectors **no** usa `autoDeleteObjects` (su custom resource requiere
  Docker): vacíalo manualmente antes de `cdk destroy`.
- `build` usa `tsc --noEmit` a propósito: emitir `.js` junto a los `.ts` hace que ts-jest resuelva
  los `.js` obsoletos en vez de los `.ts`. Si ves tests que ignoran tus cambios, borra cualquier
  `.js`/`.d.ts` en `lib/`, `bin/` y `test/`.
