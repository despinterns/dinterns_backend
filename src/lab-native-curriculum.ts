import type {LabDefinition,LabTask,LabToolchain} from './lab-curriculum.js';

type Case=[input:string,expected:string];
type Phase=[title:string,handoff:string,steps:[string,string,string],cases?:Case[]];
type Course=[slug:string,title:string,toolchain:LabToolchain,manager:string,summary:string,intro:string,starter:string,phases:[Phase,Phase,Phase]];

const python='# Read problem input from stdin. Print only the requested result.\nimport sys\n\ndef main():\n    data = sys.stdin.read()\n    # Implement the current assignment here.\n\nif __name__ == "__main__":\n    main()\n';
const maya='Maya Rao', kabir='Kabir Shah', isha='Isha Mehta';
const courses:Course[]=[
  ['c-programming','C Programming','c',kabir,'Use C17 to build a bounded dispatch queue for a warehouse.',
    'The late truck arrives in an hour. Dispatch is still counting parcels on paper. Build the intake program, then keep the queue accurate when parcels are loaded and new batches arrive.',
    '#include <stdio.h>\n#include <stdlib.h>\n\nint main(void) {\n    /* Parse the current assignment input and print the result. */\n    return 0;\n}\n',[
    ['Validate parcel weights','Start with the weigh station records before we wire up the loading queue.',[
      'Read a count N (0–32), followed by N integer weights in grams. Accept weights from 1 through 5000.',
      'Use an array with 32 slots. Print accepted count and total weight as two space-separated integers.',
      'Test zero records, 5000 g, 5001 g and negative weights.'],[['4\n700 -1 5000 5001\n','2 5700'],['0\n','0 0']]],
    ['Implement a bounded ring queue','The weigh station is stable. Dispatch now needs FIFO order after the buffer wraps.',[
      'Read an operation count N, then N lines containing ADD integer or TAKE. Store at most three values with a head, tail and count.',
      'Silently ignore ADD on a full queue. Print one line per TAKE with the oldest weight or EMPTY.',
      'Verify order when the tail wraps and when several TAKE operations happen on an empty queue.'],[['7\nADD 1\nADD 2\nADD 3\nADD 4\nTAKE\nADD 5\nTAKE\n','1\n2'],['1\nTAKE\n','EMPTY']]],
    ['Make batch intake atomic','The evening shift uploads whole batches. An invalid last row must leave the queue intact.',[
      'Extend the command parser to support BATCH k followed by k integer weights on that line. Reuse the 1–5000 rule for ADD and BATCH.',
      'Append every weight only if all are valid and the entire batch fits. Failed batches make no changes. Keep TAKE output compatible.',
      'Test rejection for invalid values and overcapacity, then test a valid batch after removing a parcel.'],[['5\nADD 7\nBATCH 2 4 -1\nBATCH 3 1 2 3\nTAKE\nTAKE\n','7\nEMPTY'],['3\nBATCH 2 9 8\nTAKE\nTAKE\n','9\n8']]],
  ]],
  ['cpp-programming','C++ Programming','cpp',kabir,'Compile C++17 and use standard collections to schedule campus equipment.',
    'The theatre opens tomorrow and two clubs were promised the same kit. Build a booking scheduler the coordinator can reproduce from a clean export.',
    '#include <iostream>\n#include <vector>\n#include <algorithm>\n\nint main() {\n    // Read requests from std::cin and print the requested result.\n}\n',[
    ['Model and sort requests','Make the raw bookings readable before deciding which are accepted.',[
      'Read N then N rows containing a one-word booking name, start and end hour. Store them in a vector of Booking objects.',
      'Drop rows with start >= end. Sort remaining rows by start, then end, then name, ascending. Print one name per line.',
      'Test equal start times and a zero-length reservation.'],[['4\nDrama 9 11\nBand 9 10\nChoir 11 12\nBad 7 7\n','Band\nDrama\nChoir']]],
    ['Select non-overlapping bookings','The coordinator needs the largest compatible set for a single kit.',[
      'Read the same rows and exclude invalid intervals. Sort by earliest end, then earliest start, then name.',
      'Select the next booking if its start is at or after the last selected end. Print selected names in selection order.',
      'Check that adjacent bookings fit and shorter overlapping bookings can improve total usage.'],[['4\nDrama 9 11\nBand 9 10\nChoir 10 11\nTalk 11 12\n','Band\nChoir\nTalk']]],
    ['Optimize weighted bookings','A rehearsal can now have higher priority than several smaller reservations.',[
      'Read N rows of name, start, end and positive priority. Drop invalid intervals.',
      'Use weighted interval scheduling. For each booking find the latest compatible predecessor and compute the maximum total priority.',
      'Print the maximum priority as an integer. Check a case where the longest reservation loses to two shorter ones.'],[['3\nDrama 9 11 8\nBand 9 10 5\nChoir 10 11 6\n','11'],['0\n','0']]],
  ]],
  ['python-programming','Python Programming','python',isha,'Run real Python and automate a library donation ledger using csv and collections.',
    'The library volunteer turns a messy donation export into a report every Friday. Build a pipeline she can run on the next file without rewriting it.',python,[
    ['Clean a CSV donation file','Find the trustworthy rows in the first export.',[
      'Read a category,amount CSV from stdin with csv.DictReader. Accept a nonblank category and positive whole-rupee amounts.',
      'Print the number of valid rows and their total, separated by one space.',
      'Test malformed amounts, an empty category and a quoted category.'],[['category,amount\nBooks,250\nSupplies,100\nBooks,invalid\n','2 350']]],
    ['Summarize by category','The volunteer now needs a breakdown she can reconcile with the ledger.',[
      'Use the same input and validation. Strip category whitespace and sum valid amounts by category using a dictionary.',
      'Print CATEGORY:TOTAL on separate lines sorted by category.',
      'Check repeated categories and a quoted category that contains a comma.'],[['category,amount\nBooks,250\nSupplies,100\nBooks,150\n','Books:400\nSupplies:100']]],
    ['Generate an auditable reconciliation','The supervisor wants input totals, accepted totals and all rejected line numbers.',[
      'Parse the CSV and apply the same rules. Track rejected record line numbers, with the header as line 1. Inputs contain one record per line.',
      'Print sorted category totals first. Then print TOTAL:<sum> and REJECTED:<comma-separated line numbers> or REJECTED:none.',
      'Test malformed values, refunds represented by negatives and a header-only file.'],[['category,amount\nBooks,250\nSupplies,invalid\nBooks,-1\n','Books:250\nTOTAL:250\nREJECTED:3,4'],['category,amount\n','TOTAL:0\nREJECTED:none']]],
  ]],
  ['java-programming','Java Programming','java',kabir,'Use javac and the JVM to build an inventory and lending service.',
    'The campus help desk is preparing loan laptops for exam week. Build a trustworthy inventory, then give staff a way to issue devices and audit returns.',
    'import java.util.*;\n\npublic class Main {\n    public static void main(String[] args) {\n        Scanner in = new Scanner(System.in);\n        // Implement the inventory commands.\n    }\n}\n',[
    ['Model and look up devices','We need stable IDs before issuing any equipment.',[
      'Read inventory count N, then N rows of id and one-word model. Keep the first registration for duplicate IDs.',
      'Read Q and then Q lookup IDs. Print the registered model or UNKNOWN on separate lines.',
      'Use a Device class and a Map keyed by ID. Test duplicate and unknown IDs.'],[['3\nL1 Studybook\nL2 Campusbook\nL1 Invalid\n2\nL1\nX\n','Studybook\nUNKNOWN']]],
    ['Enforce loan transitions','Staff needs to prevent duplicate checkout during peak traffic.',[
      'Read N device IDs, Q, then Q CHECKOUT id or RETURN id commands.',
      'Print OK for valid state changes and REJECTED for unknown IDs, duplicate checkout or a return without an open loan.',
      'Keep transition rules in a service class and test repeated checkout/return.'],[['2\nL1 L2\n5\nCHECKOUT L1\nCHECKOUT L1\nRETURN L1\nRETURN L1\nCHECKOUT X\n','OK\nREJECTED\nOK\nREJECTED\nREJECTED']]],
    ['Produce a replayable audit','A supervisor needs to see which operations succeeded and the inventory left afterwards.',[
      'Read the same input and output command results as above. Store only successful transitions in an audit collection.',
      'After the commands print AUDIT <successful count>, then OPEN <space-separated sorted IDs> or OPEN NONE.',
      'Verify re-lending after a valid return and that rejected operations do not affect the audit.'],[['2\nL1 L2\n4\nCHECKOUT L2\nCHECKOUT L1\nCHECKOUT X\nRETURN L2\n','OK\nOK\nREJECTED\nOK\nAUDIT 3\nOPEN L1']]],
  ]],
  ['android-development','Basic Kotlin Programming','kotlin',maya,'Practise console input, decisions, loops and functions in Kotlin.',
    'Our campus reading club needs a simple console tool for its weekly challenge. Start with one reader, then help the team summarise a whole week and recognise readers who reached their goal.',
    'fun main() {\n    val pages = readln().toInt()\n    // Use println to display the requested result.\n}\n',[
    ['Check a reading goal','Our first reader wants to know if they reached 20 pages today.',[
      'Read one non-negative page count with readln().toInt().',
      'Use if and else with braces. Print GOAL for 20 or more pages and KEEP READING otherwise.',
      'Use println with no prompt. Check 19, 20 and 21 pages.'],[['19\n','KEEP READING'],['20\n','GOAL'],['21\n','GOAL']]],
    ['Count pages across days','We need a weekly summary that also works for shorter reading challenges.',[
      'Read the number of days first, then one page count per line. Replace the starter input with the day count.',
      'Start a total at zero. In repeat(days) { ... } read one integer at a time and add it to the total.',
      'Print just the total. A challenge with no days should print 0.'],[['3\n10\n20\n5\n','35'],['0\n','0'],['1\n42\n','42']]],
    ['Build a challenge report','The club wants to count successful days as well as total pages.',[
      'Read a daily target, then the number of days, then one page count per day. Each number is on a separate line.',
      'Write fun reached(pages: Int, target: Int): Boolean with a return statement. Count days that reach or exceed the target.',
      'Print total pages on the first line and successful day count on the next. Use one statement per line.'],[['20\n3\n20\n10\n25\n','55\n2'],['10\n0\n','0\n0'],['5\n2\n1\n4\n','5\n0']]],
  ]],
  ['artificial-intelligence','Artificial Intelligence','python',isha,'Build and evaluate an explainable Python ticket-triage system using fictional requests.',
    'The support team wants a triage assistant it can explain to a human reviewer. Build a deterministic baseline, add an abstention policy, then evaluate its mistakes.',python,[
    ['Build a rule-based router','The team needs a baseline before it can compare more complex systems.',[
      'Read N followed by N ticket lines. Normalize text and match whole words. login belongs to account, receipt to billing.',
      'Print ACCOUNT when login occurs, otherwise BILLING when receipt occurs, otherwise REVIEW.',
      'Test mixed case, unknown words and punctuation.'],[['3\nCannot LOGIN.\nMissing receipt!\nQuestion\n','ACCOUNT\nBILLING\nREVIEW']]],
    ['Abstain on ambiguous requests','Staff found a ticket with both billing and login evidence. It needs a review decision.',[
      'Add account words login/password and billing words receipt/refund. Score distinct matching words per category.',
      'Print the strictly higher scoring queue. Print REVIEW on ties, including no matches.',
      'Verify equal evidence, a strong account score and a billing-only ticket.'],[['3\nlogin receipt\nlogin password receipt\nrefund\n','REVIEW\nACCOUNT\nBILLING']]],
    ['Evaluate automatic routing','Before the demo, show where automatic suggestions should be overridden.',[
      'Read N lines containing the gold queue, a vertical bar and the text. Use the previous scoring policy.',
      'Print CORRECT n for correct automatic predictions, WRONG n for incorrect automatic predictions and DEFERRED n for REVIEW predictions, in that order.',
      'Test ambiguous, unrecognized and manually mislabeled cases; explain limitations in submission notes.'],[['3\nACCOUNT|login\nACCOUNT|refund\nREVIEW|hello\n','CORRECT 1\nWRONG 1\nDEFERRED 1']]],
  ]],
  ['machine-learning','Machine Learning','python',isha,'Train and evaluate a small Python classifier on sample library traffic.',
    'The library manager needs to estimate when the returns counter will get busy. Train a simple threshold and show mistakes on separate holdout data.',python,[
    ['Implement a classification baseline','We need a simple classifier and known baseline before training.',[
      'Read a threshold, then N and N visitor counts. Print 1 if visits meet or exceed the threshold, otherwise 0, one per line.',
      'Put prediction in a reusable function.',
      'Test below, at and above the threshold.'],[['12\n3\n8 12 15\n','0\n1\n1']]],
    ['Train a threshold with held-out evaluation','Pick a threshold from labelled training rows only.',[
      'Read N, followed by N rows of visit counts and labels. Try thresholds from 0 through max(visits)+1.',
      'Pick the threshold giving most correct predictions. Use the smaller threshold on ties. Print threshold and correct count separated by a space.',
      'Explain why holdout labels must not be used for this decision.'],[['4\n6 0\n10 0\n14 1\n22 1\n','11 4']]],
    ['Report a holdout confusion matrix','The manager cares how many busy periods were missed after the model was frozen.',[
      'Read training rows as above, followed by a holdout row count and holdout rows with the same columns. Fit on training only.',
      'Print TP FP TN FN as four integers for the holdout. Show precision and recall in submission notes and explain any false negatives.',
      'Use an all-negative holdout to test that the counts remain coherent.'],[['4\n6 0\n10 0\n14 1\n22 1\n4\n8 0\n13 1\n28 1\n34 0\n','2 1 1 0']]],
  ]],
  ['bioinformatics','Bioinformatics','python',isha,'Use Python to validate and join fictional plant observation tables and quantify missing data.',
    'The teaching greenhouse has a plant registry and a separate fictional measurements export. Prepare a reproducible summary for the next class.',python,[
    ['Validate plant measurements','The greenhouse needs a count of usable records before comparing samples.',[
      'Read N sample IDs and then Q observation rows containing sample ID and height. Counts and IDs appear on separate lines or separated by whitespace.',
      'Accept only known IDs and positive finite heights. Count each valid measurement, including replicates.',
      'Print the valid count and rejected count separated by a space. Test unknown IDs and negative measurements.'],[['2\nP01 P02\n4\nP01 12\nP01 14\nP02 -5\nP99 9\n','2 2']]],
    ['Join measurements to the sample registry','Do not drop registered plants that have not been measured.',[
      'Read N sample IDs and Q observations as above. Preserve all sample IDs in their original order.',
      'Print ID, count and mean to two decimals. Use NA in the mean column for a sample with no valid measurements.',
      'Test duplicate measurements on one sample and a missing sample.'],[['3\nP01 P02 P03\n3\nP01 12\nP01 14\nP02 5\n','P01 2 13.00\nP02 1 5.00\nP03 0 NA']]],
    ['Compare groups without weighting replicates','Show how missing samples affect the final comparison.',[
      'Read N registry rows of ID and group, Q, and Q observation rows. Compute each valid sample mean first.',
      'For every group in alphabetical order print group, observed sample count, missing sample count and mean of observed sample means to two decimals, or NA.',
      'Explain why weighting by samples and weighting by individual measurements can lead to different conclusions.'],[['3\nP01 fern\nP02 moss\nP03 fern\n3\nP01 12\nP01 14\nP02 5\n','fern 1 1 13.00\nmoss 1 0 5.00']]],
  ]],
  ['cyber-security','Cyber Security','python',kabir,'Use Python to analyze fictional authentication logs and prepare defensive incident handoffs.',
    'The morning security team needs a concise review of overnight authentication alerts. Work from fabricated logs and explain which events deserve human follow-up.',python,[
    ['Normalize training log events','Separate valid events from malformed records before investigating patterns.',[
      'Read N lines of minute account status. Status is FAIL or OK. Reject rows with missing fields, negative minutes or unknown status.',
      'Print valid FAIL, valid OK and rejected counts separated by spaces.',
      'Test a missing status, negative timestamp and both known outcomes.'],[['4\n1 pat FAIL\n2 lee OK\n-3 pat FAIL\n4 sam\n','1 1 2']]],
    ['Detect repeated failures for review','Individual events are clear. Identify accounts with clusters of failures.',[
      'Read N valid rows using the previous format. Sort failures per account by minute.',
      'Print each account alphabetically if it has at least three failures in an inclusive five-minute window. Print NONE if no account matches.',
      'Test unordered data and the five-minute boundary.'],[['5\n8 pat FAIL\n3 pat FAIL\n5 pat FAIL\n4 lee FAIL\n7 pat OK\n','pat']]],
    ['Prepare a defensive handoff','The next analyst needs the first matching evidence window, not a guess about intent.',[
      'Identify the earliest qualifying window per account and print account, first failure minute and third failure minute, sorted by account. Print NONE if there are no windows.',
      'Use a sliding window so longer logs do not require all possible triples.',
      'In submission notes document one benign explanation, one way to verify it and how you would avoid exposing personal data.'],[['6\n9 pat FAIL\n3 pat FAIL\n5 pat FAIL\n8 pat FAIL\n4 lee OK\n1 lee FAIL\n','pat 3 8']]],
  ]],
  ['data-analytics','Data Analytics','python',isha,'Use Python to clean sales data, calculate metrics and report revenue trends.',
    'Operations needs a report that can be regenerated from the next sales export. Verify the cleaning rules before calculating totals.',python,[
    ['Clean the sales export','Make the number of valid sales and their total independently reproducible.',[
      'Read a CSV with id,category,amount,status. Accept only paid rows with nonblank IDs and categories and positive integer amounts. Keep the first valid row for each ID.',
      'Print valid count and total revenue separated by spaces.',
      'Verify that repeat IDs and cancelled sales are excluded.'],[['id,category,amount,status\nA,Books,700,paid\nA,Books,700,paid\nB,Other,400,cancelled\nC,Books,750,paid\n','2 1450']]],
    ['Aggregate category results','The team wants revenue by category before choosing its next campaign.',[
      'Use the same validation as in the first stage and group retained rows by category.',
      'Print one line of category and total for each category. Rank by decreasing revenue, then alphabetically.',
      'Test tied totals as well as a cancelled category.'],[['id,category,amount,status\nA,Books,700,paid\nB,Other,400,paid\nC,Cards,400,paid\n','Books 700\nCards 400\nOther 400']]],
    ['Compare two periods','The sales lead needs category-level changes, including categories new to the second period.',[
      'Read the same CSV with a period column appended. Period is either before or after. Deduplicate IDs separately for each period after validation.',
      'For each category in alphabetical order print category, before revenue, after revenue and after-minus-before.',
      'In submission notes explain why one period comparison alone is insufficient to establish a sustained trend.'],[['id,category,amount,status,period\nA,Books,700,paid,before\nB,Books,800,paid,after\nC,Other,400,paid,after\n','Books 700 800 100\nOther 0 400 400']]],
  ]],
  ['cloud-computing','Cloud Computing','terraform',kabir,'Use Terraform HCL to validate and plan a cloud rollout rehearsal offline.',
    'The operations team wants a rehearsal for a service release. Model healthy and degraded instances, gate a rollout and describe recovery without provisioning accounts or resources.',
    'terraform {\n  required_version = ">= 1.4"\n}\n\nlocals {\n  release = "r1"\n}\n',[
    ['Model service readiness in Terraform','Make readiness visible before any infrastructure change is planned.',[
      'Define a local candidate release and boolean readiness value. Add output readiness with the string ready for the healthy rehearsal.',
      'Run terraform init, validate and plan through the workspace. Use HCL locals and outputs only.',
      'Inspect the plan and explain what a degraded instance would do to readiness.'],[['','readiness = "ready"']]],
    ['Plan a provider-free staged rollout','Represent a target release while keeping cloud credentials out of the rehearsal.',[
      'Add a terraform_data resource named rollout with a version in its input. Keep the readiness output.',
      'Add output target_release with the string r2. Use the built-in terraform_data resource, which needs no external provider.',
      'Inspect the resource and output changes. Explain how a real deployment would handle unhealthy readiness.'],[['','target_release = "r2"']]],
    ['Plan rollback and record desired state','Document which release would be active after a rollback rehearsal.',[
      'Use locals or input variables to represent a candidate r2 and previous r1. Define output active_release with r1 for the rollback scenario.',
      'Keep resource input consistent with the active version and verify the plan without applying.',
      'In notes explain idempotency and the health signals needed before reopening traffic.'],[['','active_release = "r1"']]],
  ]],
  ['circuit-designing','Circuit Designing','spice',maya,'Write SPICE netlists and run ngspice for basic low-voltage DC circuits.',
    'The teaching bench needs a resistor-network exercise. Validate the numbers in the simulator before anyone assembles the classroom demonstration.',
    '* Teaching bench DC example\nV1 input 0 DC 5\nR1 input 0 330\n.op\n.end\n',[
    ['Simulate a single resistor','Start with the expected current from a 5 V supply.',[
      'Write a SPICE netlist with a 5 V source and a 330 ohm resistor from the source node to ground.',
      'Use .op and a .control block with op followed by print i(v1). Name the source V1.',
      'Compare the magnitude with 5 / 330 A. Explain why the current printed for the supply is negative.'],[['','i(v1) = -1.515']]],
    ['Verify a voltage-divider network','The next demonstration needs a stable 2.5 V midpoint.',[
      'Change the netlist to two 100 ohm resistors in series across 5 V. Label the midpoint mid.',
      'In the control block use op and print v(mid).',
      'Confirm the midpoint voltage and document the corresponding supply current.'],[['','v(mid) = 2.500']]],
    ['Test load effects on the divider','The teaching group wants to see why connecting a load changes the result.',[
      'Keep the previous two 100 ohm resistors and add a 100 ohm load from mid to ground.',
      'Run the operating-point analysis and print v(mid). Explain the parallel equivalent in notes.',
      'Compare nominal and loaded midpoint voltages. Describe how the result changes when load resistance grows.'],[['','v(mid) = 1.666']]],
  ]],
  ['pcb-design','PCB Design','kicad',maya,'Work with a KiCad PCB file and run board design-rule checks using kicad-cli.',
    'The electronics class needs a small low-voltage breakout layout. Build its board outline, place the connector and complete the final rule check.',
    '(kicad_pcb (version 20241229) (generator pcbnew)\n  (general (thickness 1.6))\n  (paper "A4")\n  (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (36 "B.SilkS" user) (37 "F.SilkS" user) (44 "Edge.Cuts" user))\n  (setup (pad_to_mask_clearance 0))\n  (gr_rect (start 100 100) (end 120 110) (stroke (width 0.05) (type default)) (fill none) (layer "Edge.Cuts"))\n)\n',[
    ['Prepare a board outline','Establish clear mechanical dimensions for the contractor before adding footprints.',[
      'Use a closed 20 mm by 10 mm rectangle on Edge.Cuts. Include the two copper layers in the board file.',
      'Run KiCad DRC on the board and check that it recognizes the outline. Use the downloadable file to inspect it visually in KiCad.',
      'In notes report the outline dimensions and identify its manufacturing layer.']],
    ['Place and label the connector','The class needs a connector it can orient without guessing.',[
      'Place a two-pad low-voltage connector footprint inside the outline. Give it a reference and mark pin 1 on the front silkscreen.',
      'Keep pads and silkscreen inside the outline. Run KiCad DRC and review placement visually in KiCad.',
      'In notes report the connector location, intended nets and pin spacing.']],
    ['Route and review board connectivity','The contractor now needs a layout with reproducible checks and a clear handoff.',[
      'Add a matching two-pad load footprint. Assign explicit VCC and GND nets and route the matching pads.',
      'Run DRC and resolve clearance and unconnected errors. Inspect the final routing visually in KiCad.',
      'In notes document the nets, track widths and any design-rule warnings that require review.']],
  ]],
  ['ui-ux-design','UI/UX Design','design',maya,'Build and preview SVG wireframes for an accessible appointment booking flow.',
    'The campus advising office has students abandoning the booking form. Design three connected wireframes and use the interview feedback to make the journey easier.',
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 640" role="img" aria-labelledby="title">\n  <title id="title">Appointment booking prototype</title>\n  <rect width="360" height="640" fill="#edf4ff"/>\n  <text x="20" y="36" fill="#132b56">Book an advising appointment</text>\n</svg>\n',[
    ['Design the slot-selection wireframe','Students asked to distinguish available times at a glance.',[
      'Draw a phone-first slot-selection screen with a readable heading, dates, available and unavailable slots and one clear next action.',
      'Use text and shape together to distinguish slot states. Give the SVG an informative title.',
      'In notes connect each major design decision to an observed student problem.']],
    ['Prototype error and confirmation states','Students need to correct a mistake without losing their choices.',[
      'Extend the wireframe to show selection, review and confirmation as separate labelled panels.',
      'Include a validation message, a way to change the selected slot and a clear completion state.',
      'Use the preview to inspect spacing and text labels. Document how focus would move in an interactive implementation.']],
    ['Present a usability review','Finish with a review showing how the flow responds to the original concerns.',[
      'Revise the SVG based on three scenarios: finding a slot, recovering from an error and changing a selection.',
      'Use clear labels and visible hierarchy throughout. Test the downloadable SVG at two zoom levels.',
      'Summarize findings and evidence in notes, and record any accessibility questions left for interactive testing.']],
  ]],
];

function createLab([slug,title,toolchain,manager,summary,intro,program,phases]:Course):LabDefinition{
  const toTask=([taskTitle,handoff,steps,cases]:Phase,index:number):LabTask=>({
    title:taskTitle,handoff,brief:steps[0],steps,minutes:[135,150,165][index],manualReview:true,
    starter:{html:'',css:'',js:'',api:'[]',program},
    checks:cases?.map(([stdin,expected],index)=>({kind:'program',label:'Project case '+(index+1),stdin,expected}))
      ??[{kind:'program',label:toolchain==='kicad'?'KiCad design rule check':'Parse SVG source',stdin:''}],
  });
  return {slug,title,toolchain,workspace:'toolchain',manager,summary,intro,published:true,
    tasks:[toTask(phases[0],0),toTask(phases[1],1),toTask(phases[2],2)]};
}

export const nativeLabs=courses.map(createLab);

// Exact previous seed for upgrading untouched catalogues only.
export const previousAndroidLab=createLab(['android-development','Android Development','kotlin',maya,'Compile Kotlin/JVM and test the state logic used by an Android reading app.',
    'The library wants a reading app that remembers where someone left off. The Android team needs the ViewModel-style state rules ready before connecting the screens.',
    'data class Book(val id: String, val title: String)\n\nfun main() {\n    val input = System.\u0060in\u0060.bufferedReader()\n    // Implement the current reading-app state transitions.\n}\n',[
    ['Implement list and detail state','The screen team needs predictable transitions for opening a book and going back.',[
      'Read N, followed by N rows of id and one-word title. Read Q and Q commands OPEN id or BACK.',
      'For a valid OPEN print DETAIL <title> and for BACK print LIST. An unknown ID prints MISSING.',
      'Represent screens with a sealed class or enum and keep the transition logic outside the input loop.'],[['2\na Stories\nb Poems\n4\nOPEN a\nBACK\nOPEN X\nOPEN b\n','DETAIL Stories\nLIST\nMISSING\nDETAIL Poems']]],
    ['Keep progress independent by book','The reader can switch between books. The app must restore each book’s own progress.',[
      'Read N known IDs, Q, then Q SET id percent or GET id commands.',
      'Clamp saved progress to 0–100. For GET print the stored value or 0. Unknown IDs print MISSING for either command; valid SET has no output.',
      'Test two books independently, repeated updates and both clamp boundaries.'],[['2\na b\n5\nSET a 125\nGET a\nGET b\nSET b -5\nGET b\n','100\n0\n0']]],
    ['Restore progress after a state rebuild','Before connecting Android screens, prove that reading progress survives an app recreation.',[
      'Extend the earlier commands with SAVE and RESTORE. SAVE snapshots current progress. RESTORE replaces current progress with that snapshot, or an empty map if never saved.',
      'GET retains its previous output. SAVE and RESTORE have no output. Keep snapshots copied so later edits do not alter them.',
      'Test several edits after SAVE and check RESTORE returns the older values.'],[['2\na b\n7\nSET a 20\nSAVE\nSET a 90\nSET b 30\nRESTORE\nGET a\nGET b\n','20\n0']]],
  ]]);
