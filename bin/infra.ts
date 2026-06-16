#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { WorkflowDocumentsStack } from '../lib/workflow-documents-stack';
import { ChatbotWorkflowStack } from '../lib/chatbot-workflow-stack';
import { FrontendStack } from '../lib/frontend-stack';

const app = new cdk.App();

// Todo en us-east-1 (requisito del WAF scope CLOUDFRONT). Cuenta desde el CLI.
const env: cdk.Environment = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: 'us-east-1',
};

new WorkflowDocumentsStack(app, 'WorkflowDocumentsStack', { env });
new ChatbotWorkflowStack(app, 'ChatbotWorkflowStack', { env });
new FrontendStack(app, 'FrontendStack', { env });
