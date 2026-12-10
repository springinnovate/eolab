<?xml version='1.0' encoding='utf-8'?>
<sld:StyledLayerDescriptor xmlns:sld="http://www.opengis.net/sld" version="1.0.0">
  <sld:NamedLayer>
    <sld:Name>eolab:depth</sld:Name>
    <sld:UserStyle>
      <sld:FeatureTypeStyle>
        <sld:Rule>
          <sld:RasterSymbolizer>
            <sld:Opacity>1</sld:Opacity>
            <sld:ColorMap type="ramp">
              <sld:ColorMapEntry quantity="0" color="#000000" opacity="0.2" label="min" />
              <sld:ColorMapEntry quantity="2" color="#ffffff" opacity="1" label="max" />
            </sld:ColorMap>
          </sld:RasterSymbolizer>
        </sld:Rule>
      </sld:FeatureTypeStyle>
    </sld:UserStyle>
  </sld:NamedLayer>
</sld:StyledLayerDescriptor>
