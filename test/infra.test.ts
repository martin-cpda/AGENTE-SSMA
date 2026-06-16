import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import { ChatbotWorkflowStack } from '../lib/chatbot-workflow-stack';

const env = { account: '123456789012', region: 'us-east-1' };

// Fixture local para la capa boto3: la síntesis no debe depender de `pip install`
// ni de la carpeta real (que en Windows/OneDrive puede quedar inaccesible).
const boto3LayerPath = path.join(__dirname, 'fixtures', 'boto3-layer');

test('ChatbotWorkflowStack creates core messaging resources', () => {
  const app = new cdk.App({ context: { boto3LayerPath } });
  const stack = new ChatbotWorkflowStack(app, 'TestChatbotStack', { env });
  const template = Template.fromStack(stack);

  // 3 tablas DynamoDB (Connections, Session, Prompts)
  template.resourceCountIs('AWS::DynamoDB::Table', 3);

  // SNS topic + 2 colas principales + 2 DLQ
  template.resourceCountIs('AWS::SNS::Topic', 1);
  template.resourceCountIs('AWS::SQS::Queue', 4);

  // 4 Lambdas Python
  template.resourceCountIs('AWS::Lambda::Function', 4);

  // WebSocket API + stage prod
  template.resourceCountIs('AWS::ApiGatewayV2::Api', 1);
  template.hasResourceProperties('AWS::ApiGatewayV2::Stage', {
    StageName: 'prod',
  });

  // Suscripción SNS->SQS con filtro sobre el cuerpo por direction
  template.hasResourceProperties('AWS::SNS::Subscription', {
    Protocol: 'sqs',
    FilterPolicyScope: 'MessageBody',
    FilterPolicy: Match.objectLike({ direction: ['IN'] }),
  });
});
