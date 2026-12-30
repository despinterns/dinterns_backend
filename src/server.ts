import {cleanRemovedEmployees} from './account-deletion.js';
import mongoose from 'mongoose';
import {createApp} from './app.js';
import {config} from './config.js';
import {startPayoutEmailWorker} from './payout-email.js';
import {startEmailWorker} from './email.js';
import {startInternshipWorker,startRetentionWorker} from './retention.js';
import {models,prepareTaskMinimum,prepareCoordinatorSlots,preparePayoutIndexes} from './models.js';
import {initializeAdminActivity} from './admin-activity.js';
import {startPortfolioWorker} from './portfolio.js';

import {startTicketWorker} from './ticket-lifecycle.js';

async function main(){
  await mongoose.connect(config.MONGODB_URI,{serverSelectionTimeoutMS:12000,maxPoolSize:20});
  await Promise.all(models.map(model=>model.init()));
  await prepareTaskMinimum();
  await prepareCoordinatorSlots();
  await preparePayoutIndexes();
  await cleanRemovedEmployees();
  await initializeAdminActivity();
  const stopPayoutEmailWorker=startPayoutEmailWorker();
  const stopEmailWorker=startEmailWorker();
  const stopTicketWorker=startTicketWorker();
  const stopRetentionWorker=startRetentionWorker();
  const stopInternshipWorker=startInternshipWorker();
  const stopPortfolioWorker=startPortfolioWorker();
  const server=createApp().listen(config.PORT,()=>console.log('DInterns API listening on '+config.PORT));
  server.requestTimeout=60_000;
  const shutdown=()=>{
    stopPayoutEmailWorker();
    stopEmailWorker();
    stopTicketWorker();
    stopRetentionWorker();
    stopInternshipWorker();
    stopPortfolioWorker();
    const timer=setTimeout(()=>process.exit(1),15_000);timer.unref();
    server.close(()=>{void mongoose.disconnect().then(()=>process.exit(0));});
  };
  process.on('SIGINT',shutdown);
  process.on('SIGTERM',shutdown);
}
main().catch(error=>{console.error('DInterns API startup failed',error?.name,error?.message?.includes('environment')?'Environment validation failed':'Check environment and MongoDB connectivity');process.exit(1);});
