const { expect } = require('chai')

const { stripAllTags } = require('../../../server/utils/htmlSanitizer')

describe('htmlSanitizer.stripAllTags', () => {
  it('strips encoded tags following a bare ampersand', () => {
    expect(stripAllTags('&amp; &amp;lt;img src=x onerror=alert(1)&amp;gt;')).to.equal('& ')
    expect(stripAllTags('& &lt;script&gt;alert(1)&lt;/script&gt;')).to.equal('& ')
    expect(stripAllTags('& &lt;b&gt;ok&lt;/b&gt;')).to.equal('& ok')
  })

  it('decodes and strips decimal and hexadecimal numeric entities', () => {
    expect(stripAllTags('&amp;#60;script&amp;#62;x&amp;#60;/script&amp;#62;')).to.equal('')
    expect(stripAllTags('&amp;#60;b&amp;#62;bold&amp;#60;/b&amp;#62;')).to.equal('bold')
    expect(stripAllTags('&amp;#x3c;img src=x onerror=alert(1)&amp;#x3e;')).to.equal('')
    expect(stripAllTags('&amp;#X3c;img src=x onerror=alert(1)&amp;#X3e;')).to.equal('')
    expect(stripAllTags('&#X3C;b&#X3E;ok&#X3C;/b&#X3E;')).to.equal('ok')
    expect(stripAllTags('&#x3C;b&#x3E;bold&#x3C;/b&#x3E;')).to.equal('bold')
  })

  it('handles null, surrogate, and out-of-range numeric entities safely', () => {
    expect(stripAllTags('a&amp;#0;b')).to.equal('ab')
    expect(stripAllTags('a&amp;#99999999;b')).to.equal('a&#99999999;b')
    expect(stripAllTags('a&amp;#xD800;b')).to.equal('a&#xD800;b')
    expect(stripAllTags('a&#0;b')).to.equal('a\ufffdb')
  })

  it('strips deeply nested multi-pass encodings and preserves plain comparisons', () => {
    const deeplyEncoded = '&amp;amp;amp;amp;amp;amp;amp;lt;script&amp;amp;amp;amp;amp;amp;amp;gt;ok&amp;amp;amp;amp;amp;amp;amp;lt;/script&amp;amp;amp;amp;amp;amp;amp;gt;'
    expect(stripAllTags(deeplyEncoded)).to.equal('')
    const deeplyEncodedBold = '&amp;amp;amp;amp;amp;amp;amp;lt;b&amp;amp;amp;amp;amp;amp;amp;gt;ok&amp;amp;amp;amp;amp;amp;amp;lt;/b&amp;amp;amp;amp;amp;amp;amp;gt;'
    expect(stripAllTags(deeplyEncodedBold)).to.equal('ok')
    expect(stripAllTags('3 &lt; 5')).to.equal('3 < 5')
  })

  it('leaves entities encoded when shouldDecodeEntities is false', () => {
    expect(stripAllTags('<b>hi</b> &amp;lt;script&amp;gt;', false)).to.equal('hi &amp;lt;script&amp;gt;')
  })
})
