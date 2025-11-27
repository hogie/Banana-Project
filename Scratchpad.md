hogie@Hogies-MacBook-Air async-js % curl "$BANANA_API/status" && date +"%Y-%m-%dT%H:%M:%S"
{"peeled":false,"bananaId":null,"assignedSubscriberId":null,"subscribers":1,"standState":"idle"}2025-11-26T18:03:12
hogie@Hogies-MacBook-Air async-js % 

hogie@Hogies-MacBook-Air async-js % aws logs tail /aws/lambda/BananaInfraStack-BananaStandLambda3B674B39-V79lcyAtyQ7H --since 5m 
2025-11-26T18:03:09.599000+00:00 2025/11/26/[$LATEST]b53ec2124c394bfd8ea7f7a2ef9e7fea INIT_START Runtime Version: nodejs:18.v96	Runtime Version ARN: arn:aws:lambda:us-east-1::runtime:09b3ce2fcac5e073136005f4073a1a934831c7cf34c2d3054c7ece4474f4bee0
2025-11-26T18:03:10.114000+00:00 2025/11/26/[$LATEST]b53ec2124c394bfd8ea7f7a2ef9e7fea START RequestId: 1246c6c7-4994-4c67-9244-e5193cd0c0c6 Version: $LATEST
2025-11-26T18:03:12.071000+00:00 2025/11/26/[$LATEST]b53ec2124c394bfd8ea7f7a2ef9e7fea END RequestId: 1246c6c7-4994-4c67-9244-e5193cd0c0c6
2025-11-26T18:03:12.072000+00:00 2025/11/26/[$LATEST]b53ec2124c394bfd8ea7f7a2ef9e7fea REPORT RequestId: 1246c6c7-4994-4c67-9244-e5193cd0c0cDuration: 1957.09 ms	Billed Duration: 2468 ms	Memory Size: 128 MB	Max Memory Used: 99 MB	Init Duration: 510.62 ms
hogie@Hogies-MacBook-Air async-js % aws logs tail /aws/lambda/BananaInfraStack-BananaStandLambda3B674B39-V79lcyAtyQ7H --since 5m 
2025-11-26T18:03:09.599000+00:00 2025/11/26/[$LATEST]b53ec2124c394bfd8ea7f7a2ef9e7fea INIT_START Runtime Version: nodejs:18.v96	Runtime Version ARN: arn:aws:lambda:us-east-1::runtime:09b3ce2fcac5e073136005f4073a1a934831c7cf34c2d3054c7ece4474f4bee0
2025-11-26T18:03:10.114000+00:00 2025/11/26/[$LATEST]b53ec2124c394bfd8ea7f7a2ef9e7fea START RequestId: 1246c6c7-4994-4c67-9244-e5193cd0c0c6 Version: $LATEST
2025-11-26T18:03:12.071000+00:00 2025/11/26/[$LATEST]b53ec2124c394bfd8ea7f7a2ef9e7fea END RequestId: 1246c6c7-4994-4c67-9244-e5193cd0c0c6
2025-11-26T18:03:12.072000+00:00 2025/11/26/[$LATEST]b53ec2124c394bfd8ea7f7a2ef9e7fea REPORT RequestId: 1246c6c7-4994-4c67-9244-e5193cd0c0cDuration: 1957.09 ms	Billed Duration: 2468 ms	Memory Size: 128 MB	Max Memory Used: 99 MB	Init Duration: 510.62 ms
hogie@Hogies-MacBook-Air async-js % 

hogie@Hogies-MacBook-Air async-js % curl "$BANANA_EATER/status" && date +"%Y-%m-%dT%H:%M:%S"
{"banana":"eaten","waiting":false,"subscriberId":"06f3d3a0-3017-4aac-8d43-c869b468c1bb"}2025-11-26T18:03:04
hogie@Hogies-MacBook-Air async-js % curl "$BANANA_EATER/status" && date +"%Y-%m-%dT%H:%M:%S"
{"banana":"eaten","waiting":false,"subscriberId":"06f3d3a0-3017-4aac-8d43-c869b468c1bb"}2025-11-26T18:04:08
hogie@Hogies-MacBook-Air async-js % 

hogie@Hogies-MacBook-Air ~ % aws logs tail /aws/lambda/BananaInfraStack-BananaEaterLambda4EACBD91-LmWxpvFFtDwJ --since 5m
2025-11-26T18:03:01.921000+00:00 2025/11/26/[$LATEST]1a257a9dfeea4a17be5feb967c77fa52 INIT_START Runtime Version: nodejs:18.v96	Runtime Version ARN: arn:aws:lambda:us-east-1::runtime:09b3ce2fcac5e073136005f4073a1a934831c7cf34c2d3054c7ece4474f4bee0
2025-11-26T18:03:02.432000+00:00 2025/11/26/[$LATEST]1a257a9dfeea4a17be5feb967c77fa52 START RequestId: 1e4b4779-37c5-4ce6-9128-35fb762d1910 Version: $LATEST
2025-11-26T18:03:04.233000+00:00 2025/11/26/[$LATEST]1a257a9dfeea4a17be5feb967c77fa52 END RequestId: 1e4b4779-37c5-4ce6-9128-35fb762d1910
2025-11-26T18:03:04.233000+00:00 2025/11/26/[$LATEST]1a257a9dfeea4a17be5feb967c77fa52 REPORT RequestId: 1e4b4779-37c5-4ce6-9128-35fb762d191Duration: 1800.78 ms	Billed Duration: 2308 ms	Memory Size: 128 MB	Max Memory Used: 99 MB	Init Duration: 506.69 ms
hogie@Hogies-MacBook-Air ~ % 
