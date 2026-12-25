/** Example templates. In their own file, so they are ready before the service pages that use them. */
export const SAMPLES: Record<string, string> = {
  serverless: `# A comment starts with #
AWSTemplateFormatVersion: "2010-09-09"
Description: A queue, a table, files and news
Parameters:
  Prefix:
    Type: String
    Default: shop
    AllowedPattern: "[a-z][a-z0-9-]*"
Resources:
  Orders:
    Type: AWS::SQS::Queue
    Properties:
      QueueName: !Sub "\${Prefix}-orders"
      VisibilityTimeout: 45
  Files:
    Type: AWS::S3::Bucket
    Properties:
      BucketName: !Sub "\${Prefix}-files-123"
  Table:
    Type: AWS::DynamoDB::Table
    DependsOn: Orders
    Properties:
      TableName: !Sub "\${Prefix}-table"
      KeySchema:
        - AttributeName: id
          KeyType: HASH
  News:
    Type: AWS::SNS::Topic
    Properties:
      TopicName: !Sub "\${Prefix}-news"
Outputs:
  QueueArn:
    Value: !GetAtt Orders.Arn
    Export:
      Name: !Sub "\${AWS::StackName}-queue-arn"
`,
  web: `Description: A web server in its own network
Parameters:
  Env:
    Type: String
    Default: dev
    AllowedValues: [dev, prod]
Mappings:
  Size:
    dev: { Type: t3.micro }
    prod: { Type: t3.small }
Conditions:
  IsProd: !Equals [!Ref Env, prod]
Resources:
  Network:
    Type: AWS::EC2::VPC
    Properties: { CidrBlock: 10.60.0.0/16 }
  PublicA:
    Type: AWS::EC2::Subnet
    Properties:
      VpcId: !Ref Network
      CidrBlock: !Select [0, !Cidr [!GetAtt Network.CidrBlock, 4, 8]]
      AvailabilityZone: !Select [0, !GetAZs ""]
      MapPublicIpOnLaunch: true
  Gateway:
    Type: AWS::EC2::InternetGateway
  Attach:
    Type: AWS::EC2::VPCGatewayAttachment
    Properties: { VpcId: !Ref Network, InternetGatewayId: !Ref Gateway }
  Routes:
    Type: AWS::EC2::RouteTable
    Properties: { VpcId: !Ref Network }
  Internet:
    Type: AWS::EC2::Route
    DependsOn: Attach
    Properties: { RouteTableId: !Ref Routes, DestinationCidrBlock: 0.0.0.0/0, GatewayId: !Ref Gateway }
  Join:
    Type: AWS::EC2::SubnetRouteTableAssociation
    Properties: { SubnetId: !Ref PublicA, RouteTableId: !Ref Routes }
  WebGroup:
    Type: AWS::EC2::SecurityGroup
    Properties:
      VpcId: !Ref Network
      SecurityGroupIngress:
        - { IpProtocol: tcp, FromPort: 80, ToPort: 80, CidrIp: 0.0.0.0/0 }
  Server:
    Type: AWS::EC2::Instance
    DependsOn: [Internet, Join]
    Properties:
      InstanceType: !FindInMap [Size, !Ref Env, Type]
      SubnetId: !Ref PublicA
      SecurityGroupIds: [!Ref WebGroup]
      UserData:
        Fn::Base64: |
          #!/bin/bash
          yum install -y httpd
          systemctl enable --now httpd
          echo "Hello from CloudFormation" > /var/www/html/index.html
  Alerts:
    Type: AWS::SNS::Topic
    Condition: IsProd
Outputs:
  Address:
    Value: !Sub "http://\${Server.PublicIp}"
`,
}
