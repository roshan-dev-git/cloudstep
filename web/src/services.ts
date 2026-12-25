export interface Service { key: string; name: string; group: string; about: string; /** Permission needed to open the service. */ action: string; pages: [path: string, label: string][] }
export const SERVICES: Service[] = [
  { key: 'ec2', name: 'EC2', group: 'Compute', about: 'Virtual servers in the cloud', action: 'ec2:DescribeInstances', pages: [['', 'Instances'], ['launch', 'Launch an instance'], ['templates', 'Launch templates'], ['amis', 'AMIs'], ['volumes', 'Volumes'], ['snapshots', 'Snapshots'], ['security-groups', 'Security groups'], ['key-pairs', 'Key pairs'], ['load-balancers', 'Load balancers'], ['target-groups', 'Target groups'], ['auto-scaling', 'Auto Scaling groups']] },
  { key: 's3', name: 'S3', group: 'Storage', about: 'Scalable storage in the cloud', action: 's3:ListAllMyBuckets', pages: [['', 'Buckets']] },
  { key: 'efs', name: 'EFS', group: 'Storage', about: 'Managed file storage for EC2', action: 'elasticfilesystem:DescribeFileSystems', pages: [['', 'File systems']] },
  { key: 'rds', name: 'RDS', group: 'Database', about: 'Managed relational database service', action: 'rds:DescribeDBInstances', pages: [['', 'Databases'], ['create', 'Create database'], ['snapshots', 'Snapshots']] },
  { key: 'vpc', name: 'VPC', group: 'Networking', about: 'Isolated cloud resources', action: 'ec2:DescribeVpcs', pages: [['', 'VPCs and subnets']] },
  { key: 'route53', name: 'Route 53', group: 'Networking', about: 'Scalable DNS and domain names', action: 'route53:ListHostedZones', pages: [['', 'Hosted zones'], ['health', 'Health checks'], ['test', 'Test DNS answers']] },
  { key: 'iam', name: 'IAM', group: 'Security', about: 'Manage access to AWS resources', action: 'iam:ListUsers', pages: [['', 'Users'], ['groups', 'User groups'], ['roles', 'Roles'], ['policies', 'Policies'], ['simulator', 'Policy simulator'], ['account', 'Account settings'], ['report', 'Credential report']] },
]
export const LEARN: [string, string][] = [['', 'Labs'], ['workflows', 'Guided workflows'], ['exercises', 'Section exercises'], ['practice', 'Practice and mock exam'], ['progress', 'Progress']]
