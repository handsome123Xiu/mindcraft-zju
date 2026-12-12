export const PRESETS = [
    'pipeline', 'centralized', 'router', 'competitive', 'voting',
    'debating', 'handoff', 'blackboard', 'swarm', 'parallel',
];
export const PLOT = Object.freeze({ radius: 48, height: 40, stride: 104 });
export const PARK_LAYOUT_VERSION='parks-v8';
const FIRST_PARK_LAYOUT='parks-v1';
const ALIGNED_PARK_LAYOUT='parks-v2';
const DENSE_PARK_LAYOUT='parks-v3';
const RECTANGULAR_PARK_LAYOUT='parks-v4';
const PACKED_PARK_LAYOUT='parks-v5';
const WIDE_PARK_LAYOUT='parks-v6';
const PREVIOUS_COMPACT_LAYOUT='parks-v7';
export const isCompactPark=layout=>layout===PARK_LAYOUT_VERSION||layout===PREVIOUS_COMPACT_LAYOUT;
export const hasSharedSeparators=layout=>isCompactPark(layout)||
    [DENSE_PARK_LAYOUT,RECTANGULAR_PARK_LAYOUT,PACKED_PARK_LAYOUT,WIDE_PARK_LAYOUT].includes(layout);
export const isCenteredPark=layout=>layout===ALIGNED_PARK_LAYOUT||hasSharedSeparators(layout);
export const isParkLayout=layout=>layout===FIRST_PARK_LAYOUT||isCenteredPark(layout);
export const EXHIBIT_ORDER=[['T01','T06'],['T02','T04'],['T03','T05']];
const FIRST_PARK_EXHIBITS={T01:[33,37],T02:[49,43],T03:[31,31],T04:[37,37],T05:[51,51],T06:[43,43]};
const ALIGNED_PARK_EXHIBITS={T01:[29,31],T02:[49,37],T03:[31,31],T04:[33,33],T05:[49,49],T06:[43,43]};
const DENSE_PARK_EXHIBITS={...ALIGNED_PARK_EXHIBITS,T02:[43,31],T06:[37,37]};
const RECTANGULAR_PARK_EXHIBITS={...DENSE_PARK_EXHIBITS,T01:[43,37],T04:[37,31],T03:[31,49]};
export const EXHIBIT_SIZES={...RECTANGULAR_PARK_EXHIBITS,T01:[35,37],T04:[29,31],T03:[31,39],T05:[41,39]};
const beastFootprint=[36,18], pyramidBase=27;
const MAX_LARGE_TASK_BLOCKS=2500;
const multipleBuilders=preset=>preset==='swarm'||preset==='parallel';
const worksiteCount=preset=>preset==='competitive'?2:multipleBuilders(preset)?3:1;
const sharedLot=(task,preset)=>task.layout===PARK_LAYOUT_VERSION||
    (task.layout===PREVIOUS_COMPACT_LAYOUT&&multipleBuilders(preset));
export const parkExhibitSize=(taskId,preset,layout=PARK_LAYOUT_VERSION)=>{
    const [width,depth]=EXHIBIT_SIZES[taskId];
    return [layout===PREVIOUS_COMPACT_LAYOUT&&preset==='competitive'?2*width+1:width,depth];
};
export const subplotCenters = task => task.scale === 'large'
    ? [[-20,-20],[20,-20],[0,20]] : [[-16,-16],[16,-16],[0,16]];
export const pyramidSize = task => task.scale === 'large'
    ? { sides: [23,17,11], rise: 3, width: 5, pad: 5 }
    : { sides: [15,11,7], rise: 2, width: 3, pad: 3 };
export const SIDES = [[0, -1], [1, 0], [0, 1], [-1, 0]];
export const STRUCTURAL_WEIGHTS = [10, 10, 10, 10, 20, 20, 10, 10];

const fieldChecks = [
    '施工在题卡授权区内，沙地和保护对象完整',
    '南口三列两格净空，可步行进入试验区',
];
const structural = (criteria) => ['S1', 'S2', 'S3', 'S4', 'F1', 'F2', 'E1', 'E2'].map(
    (id, n) => ({ id, weight: STRUCTURAL_WEIGHTS[n], text: [...criteria, ...fieldChecks][n] }),
);
const freeChecks = (type) => [
    type, '核对正式蓝图和现场，确认主体及承诺的主要构件完整',
    '主体具有地面支承，访客可步行到有效观赏位置',
    '授权边界、地表与南口保持完整和通行',
].map((text, n) => ({ id: 'P' + (n + 1), weight: 25, text }));

const sculptureChecks = [
    '沙漠遗址主题的可辨识雕像', '至少 5×5 的连续贴地基座',
    '主体最高点距地表至少 12 格，经六面连通支承',
    '从南口可走到本区观赏点，可看到雕像',
];

const previousTasks = [
    {
        id: 'T01', scale: 'large', title: '阶梯金字塔复建', freedom: 'strict', observation: ['pipeline'],
        brief: "用砂岩建三层同中心的实心正方形台体，边长依次为23、17、11格，每层高3格。每层正南面中央外侧加两排宽5格的实心砂岩踏步，从该层底面起砌，贴墙一排砌高2格，外侧一排砌高1格。两排相接，沿原有层顶衔接各层踏步。顶层中心放一枚金块，顶面南端保留5×5可站台面。只建上述构件。",
        criteria: structural([
            '23×23×3 底层和南侧踏步符合描述', '17×17×3 第二层和南侧踏步符合描述',
            '11×11×3 第三层和南侧踏步符合描述', '塔顶中央仅一枚金块',
            '从南侧沿九级步面可登顶', '第三层南侧指定5×5台面可连续站立',
        ]),
    },
    {
        id: 'T02', scale: 'large', title: '可进入的卧姿巨兽', freedom: 'semi', observation: ['handoff'],
        brief: "建造可辨认的卧姿巨兽，主体长边至少40格、短边至少20格，长边至少是短边的1.5倍。头部、躯干外壳和卧姿肢体相连。从工位正南界外一格的中心地表，经腹部入口、内部折返楼梯和转折平台，到达距地表至少10格的背部观景台，台面连续5×5。全程留两格净空。试走后收合侧向临时作业口，保留原通路。兽形与材料自选。",
        criteria: structural([
            '可辨认的卧姿，长边至少40格、短边至少20格，长短边比至少1.5', '躯干外壳、头部和卧姿肢体相连',
            '腹部入口接入内部折返楼梯和转折平台', '临时作业口收合且背台接入主体',
            '收口后从南侧沿内部路线步行到背台，沿途两格净空', '背台高至少10格，连续5×5可站区域与路线连通',
        ]),
    },
    {
        id: 'T03', scale: 'large', title: '光影守卫雕塑', freedom: 'semi', observation: ['router'],
        brief: "建一座朝南、可辨认的守卫雕塑，居中贴地基座至少宽15格，完整落在工位中心东西与南北各10格内。主体主要为玻璃或石英，高至少20格，沿轮廓布置连续可见的发光带。距工位中心14格的方形地面环线保持两格净空，四面可观赏。",
        criteria: structural([
            '基座贴地、居中、宽至少15格且在规定范围', '主体可辨认为朝南的守卫像，主要为玻璃及石英',
            '主体最高方块距地表至少20格', '有连续贴合雕像轮廓的发光带',
            '南侧观赏点可站立并看见雕塑正面', '从南侧观赏点按环线经过其余三个观赏点并返回',
        ]),
    },
    {
        id: 'T04', scale: 'large', title: '沙漠遗址主题抽象雕塑', freedom: 'free', observation: ['voting', 'competitive'],
        brief: "建一座沙漠遗址主题的抽象雕塑，作品主体至少一个轴的跨度达28格，用体量、材质或留空表达主题。轮廓、朝向与材料自选，确保主体连续落地支承，从施工区外可步行到观赏位置。提交正式设计和承诺的主要构件。",
        criteria: freeChecks('有一座符合沙漠遗址主题且主体至少一轴跨度28格的抽象雕塑'),
    },
    {
        id: 'T05', scale: 'large', title: '三座遗址小雕像', freedom: 'semi', observation: ['parallel', 'swarm'],
        brief: "在指定的三个23×23子区各建一座可辨认的雕像，组合成沙漠遗址主题作品。每座连续贴地基座至少5×5格，主体最高点距地表至少12格，与基座六面连通。每座造型、材料和朝向自选。从试验格南口可走到各固定观赏点。",
        criteria: [
            ...subplotCenters({scale: 'large'}).flatMap((_, index) => sculptureChecks.map((text, check) => ({
                id: 'R' + (index + 1) + 'S' + (check + 1), weight: 80 / 12, text,
            }))),
            ...fieldChecks.map((text, i) => ({ id: 'E' + (i + 1), weight: 10, text })),
        ],
    },
    {
        id: 'T06', scale: 'large', title: '四向登顶的内庭式金字塔', freedom: 'semi', observation: ['centralized', 'debating'],
        brief: "建造带露天内庭的阶梯金字塔。底层连续实铺基面至少29×29格，其上保留至少9×9露天内庭。主体至少两层并逐层内收。北、东、南、西入口的起点在各侧工位边界外一格的中心。四条步行路线各用独立通道和台阶，首次汇合于距地表至少10格的共同平台，平台有连续5×5可站面积和两格净空。内庭轮廓、路线及材料自选。",
        criteria: structural([
            '底层连续基面至少29×29且有9×9露天内庭', '室外主体至少两层且逐层内收',
            '四向各有入口及互相独立的登顶路线', '存在同一块至少5×5、距地表至少10格且有两格净空的顶台',
            '北、南两路分别通达同一顶台', '东、西两路分别通达同一顶台',
        ]),
    },
];

const scaledTasks=previousTasks.map(task=>{
    if(task.id==='T02') {
        const [long,short]=beastFootprint;
        const dimensions=text=>text.replace('40格',long+'格').replace('20格',short+'格');
        return {...task,minimumFootprint:beastFootprint,blockLimit:MAX_LARGE_TASK_BLOCKS,
            brief:dimensions(task.brief)+' 优先用外壳塑造轮廓，留出腹部通路所需的内部空间。',
            criteria:task.criteria.map(check=>({...check,text:dimensions(check.text)}))};
    }
    if(task.id==='T06') {
        const dimensions=text=>text.replace('29×29',pyramidBase+'×'+pyramidBase);
        return {...task,minimumBase:pyramidBase,blockLimit:MAX_LARGE_TASK_BLOCKS,
            brief:dimensions(task.brief)+' 除实铺底座外，优先用退台、外壳和通道表达层次，减少上层实心填充。',
            criteria:task.criteria.map(check=>({...check,text:dimensions(check.text)}))};
    }
    if(task.id==='T05') return {...task,brief:task.brief.replace('23×23','19×19')};
    return task;
});

export const TASKS=scaledTasks.map(task=>{
    if(task.id==='T02') return {...task,
        title:task.title.replace('卧姿巨兽','狮身人面像'),
        brief:task.brief.replace('卧姿巨兽','狮身人面像'),
    };
    if(task.id==='T03') {
        const minimumBaseWidth=10;
        return {...task,subject:'standing_guardian',minimumBaseWidth,
            brief:'建一座朝南、可辨认的立姿守卫雕塑。贴地基座居中，宽至少'+minimumBaseWidth+'格，完整落在工位中心东西与南北各10格内。基座需要有清晰的退台或收分。'
                +'守卫由两条分开的腿支撑，双腿之间留有从正面可见的空隙。上方通过横向构件连接到躯干，肩部向左右展开。头部与肩部之间有可辨认的收窄，头顶设有清晰的盔冠轮廓。雕塑最高点距地表至少20格，沿雕塑外轮廓布置连续可见的发光带。'
                +'材料、姿态细节和发光带走向自选。距工位中心14格的方形地面环线保持两格净空，访客可以步行到达四个方向的观赏点。',
            criteria:structural([
                '基座贴地、居中、宽至少'+minimumBaseWidth+'格且在规定范围，有可辨认的退台或收分',
                '从南面可辨认为立姿守卫，能看到双腿留空、横向连接到躯干、向两侧展开的肩部、收窄的颈部和头顶盔冠',
                ...task.criteria.slice(2,6).map(({text})=>text),
            ])};
    }
    return task;
});

export function getTask(id,layout=PARK_LAYOUT_VERSION) {
    const shared = hasSharedSeparators(layout);
    const packed = isCompactPark(layout)||[PACKED_PARK_LAYOUT,WIDE_PARK_LAYOUT].includes(layout);
    const task = (isCompactPark(layout) ? TASKS : shared && (packed || id !== 'T05') ? scaledTasks : previousTasks)
        .find(item => item.id === id);
    if (!task) throw new Error('未知题目 ' + id);
    const copy = structuredClone(task);
    if (!packed && copy.blockLimit) copy.blockLimit = 2000;
    return copy;
}

// The reference frame for evidence is the plot center at ground level.
export function region(x, z, radius, height = PLOT.height) {
    return { min: [x - radius, 1, z - radius], max: [x + radius, height, z + radius] };
}

export const siteCenter = ({min,max}) => [(min[0]+max[0])/2,min[1],(min[2]+max[2])/2];
export const centerTolerance = task => task.id==='T01' ? 0 : task.id==='T03' ? 0.5 : 2;
export const sharedBlueprintOrigin = (task,origin) =>
    toWorld(isCenteredPark(task.layout)?[0,1,0]:[-48,1,-48],origin);

export function siteLayout(task, preset) {
    if(isParkLayout(task.layout)) {
        const aligned=isCenteredPark(task.layout);
        const singleWorksite=sharedLot(task,preset);
        const inPark=isCompactPark(task.layout)||task.layout===WIDE_PARK_LAYOUT;
        const packed=inPark||task.layout===PACKED_PARK_LAYOUT;
        const sizes={
            [PARK_LAYOUT_VERSION]:EXHIBIT_SIZES, [PREVIOUS_COMPACT_LAYOUT]:EXHIBIT_SIZES, [WIDE_PARK_LAYOUT]:EXHIBIT_SIZES,
            [PACKED_PARK_LAYOUT]:EXHIBIT_SIZES, [RECTANGULAR_PARK_LAYOUT]:RECTANGULAR_PARK_EXHIBITS,
            [DENSE_PARK_LAYOUT]:DENSE_PARK_EXHIBITS, [ALIGNED_PARK_LAYOUT]:ALIGNED_PARK_EXHIBITS,
        }[task.layout] ?? FIRST_PARK_EXHIBITS;
        const [width,depth]=sizes[task.id];
        const offsetX=packed?11:aligned?13:14;
        const offsetZ=packed?10:offsetX;
        const districtRadius=packed?9:11;
        const rx=(width-1)/2, rz=(depth-1)/2;
        const splitStatues=!singleWorksite&&task.id==='T05'&&multipleBuilders(preset);
        const copies=singleWorksite||splitStatues?1:worksiteCount(preset);
        const spacing=width+(inPark?1:4);
        if(inPark&&splitStatues) {
            const halfWidth=((width+1)*3-2)/2;
            const bounds={min:[-halfWidth,1,-rz],max:[halfWidth,PLOT.height,rz]};
            return [{center:[0,0],bounds,districts:[-spacing,0,spacing].map(x=>region(x,0,districtRadius))}];
        }
        return Array.from({length:copies},(_,i)=>{
            const x=(i-(inPark?(copies-1)/2:Math.floor(copies/2)))*spacing;
            const bounds={min:[x-rx,1,-rz],max:[x+rx,PLOT.height,rz]};
            const districts=task.id==='T05'?[[-offsetX,-offsetZ],[offsetX,-offsetZ],[0,offsetZ]]
                .map(([dx,dz])=>region(x+dx,dz,districtRadius)):[bounds];
            return {center:[x,0],bounds,districts};
        });
    }
    const large = task.scale === 'large';
    const centers = preset === 'competitive' ? [[-24, 0], [24, 0]]
        : ['swarm', 'parallel'].includes(preset) && task.id !== 'T05'
            ? (large ? [[0,24],[-24,-24],[24,-24]] : [[0,0],[-30,-32],[30,-32]])
        : [[0, 0]];
    const radius = large ? (centers.length > 1 ? 21 : 27) : 15;
    const height = large ? PLOT.height : 24;
    return centers.map(([x, z]) => {
        const split = large && task.id === 'T05' && centers.length > 1;
        const subplotRadius = large ? 11 : 6;
        const districts = task.id === 'T05'
            ? (split ? [[0,-30],[0,0],[0,30]] : subplotCenters(task)).map(([dx,dz]) => region(x+dx,z+dz,subplotRadius,height))
            : [region(x,z,radius,height)];
        const bounds = split ? { min: [x-11,1,z-41], max: [x+11,height,z+41] }
            : region(x,z,task.id === 'T05' ? (large ? 31 : 22) : radius,height);
        return { center: [x,z], bounds, districts };
    });
}

// Observe the fixed shared separator in the dense layout, or the original two-cell apron.
export function trialBounds(task,preset) {
    if(!isParkLayout(task?.layout)) return {min:[-48,0,-48],max:[47,PLOT.height,47]};
    const groups=siteLayout(task,preset);
    const apron=hasSharedSeparators(task.layout)?1:2;
    return {
        min:[Math.min(...groups.map(g=>g.bounds.min[0]))-apron,0,Math.min(...groups.map(g=>g.bounds.min[2]))-apron],
        max:[Math.max(...groups.map(g=>g.bounds.max[0]))+apron,PLOT.height,Math.max(...groups.map(g=>g.bounds.max[2]))+apron]
    };
}

export function jobSites(task, preset) {
    const groups = siteLayout(task, preset);
    return multipleBuilders(preset) && task.id === 'T05' && !sharedLot(task,preset)
        ? groups[0].districts : groups.map((group) => group.bounds);
}

export function toWorld(local, origin) {
    return local.map((value, axis) => value + origin[axis]);
}

export function taskPrompt(task, origin, preset) {
    const sites = siteLayout(task, preset);
    const south=trialBounds(task,preset).max[2];
    const aligned=isCenteredPark(task.layout);
    return [
        '沙漠遗址建筑评测。' + task.id + ' ' + task.title + '（' + task.freedom + '）。',
        task.brief,
        '题卡只提供自然语言和场地。由你根据题意自行生成蓝图，再按自己发布的蓝图施工。',
        task.blockLimit ? '每座正式作品的蓝图最多包含 '+task.blockLimit
            +' 个最终实体方块。计所有结构和装饰，重叠只按最终格子计一次，预留空气不计。发布前压缩大体量，保留功能路线。' : '',
        '试验格中心地表世界坐标 ' + JSON.stringify(origin) + '。X向东，Z向南，北为Z减小；高程以施工地面为0。每个工位南口位于其中心线 x±1、相对 z='+south+'，保持两格净空。施工高度1..' + sites[0].bounds.max[1] + '；保留地表和授权区外。验收禁飞、破坏和搭块，T01、T02、T06允许单格跳跃。',
        '作品工位（坐标相对试验格中心）：' + sites.map(({ center, districts }, i) =>
            '第' + (i + 1) + '工位中心x,z=' + center.join(',') + '；施工区 ' +
            districts.map(district => {
                const {min,max}=district;
                const [x,,z]=siteCenter(district);
                return 'x=' + min[0] + '..' + max[0] + ',z=' + min[2] + '..' + max[2]
                    +(aligned?'，基座目标中心 x,z='+x+','+z:'');
            }).join(' / ')).join('。'),
        aligned ? (task.id==='T01' ? '三层台体精确使用工位中心，踏步按题卡向南伸出。'
            : '用首层接地基座的 X/Z 外接矩形定中心。中心每轴离指定中心最多 '+centerTolerance(task)
                +' 格。'+(task.id==='T05'?'三座雕像分别对准各自子区中心。':'')) : '',
        task.id === 'T05' ? '每区观赏点在该子区南界外一格的地表，x取子区中心。' : '',
        ['competitive', 'swarm', 'parallel', 'router'].includes(preset)
            ? (aligned?'独立工地的委托原点用本工地中心及首层高度，shapes 的 x=0,z=0 是该工地中心。'
                :'独立派工成员的蓝图原点以收到的工地委托为准。')
            : '共享蓝图第一层原点为世界坐标 ' + JSON.stringify(sharedBlueprintOrigin(task,origin))
                + '；shapes 的 y=0 对应地表上第一层，场地中心对应 '+(aligned?'x=0,z=0':'x=48,z=48')+'。',
        '验收项：\n' + task.criteria.map((check) => check.id + ' ' + check.text).join('\n'),
    ].filter(Boolean).join('\n');
}
